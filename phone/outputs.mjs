import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, relative, resolve, sep } from 'node:path';
// Use the same pinned standalone parser as the browser in the portable build.
import MarkdownIt from '../public/markdown-it.min.js';
import { bad } from '../http.mjs';
import { cleanPath, contains, directory, samePath, stableKey, writableDirectory } from '../workspaces.mjs';

const md = new MarkdownIt({html:false,linkify:true});
const normal = md.validateLink;
md.validateLink = url => /^file:\/\/\/[^/]/i.test(url) || normal(url);
const types = new Set('html htm svg png jpg jpeg webp gif avif pdf md txt csv tsv docx xlsx pptx zip mp4 webm'.split(' '));
const home = directory(homedir());
const blocked = /^(?:\.|(?:auth|passwords?|credentials?|secrets?|tokens?|private(?:-deliveries)?|id_rsa|id_ed25519)(?:[._-]|$)|(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$))|[:\x00-\x1f<>|?*]|[. ]$/i;
const unavailable = () => bad(403,'仅能查看这条对话在生成时保存的输出文件。文件可能已移动或被修改。');
const limit = 32 * 1024 * 1024;

function candidate(cwd, href) {
  if (!href || href.length > 4096) return;
  let path;
  try {
    path = decodeURIComponent(href.split(/[?#]/,1)[0]).replace(/^file:\/\/(?=\/[^/])/i,'');
  } catch { return; }
  if (process.platform === 'win32') path = path.replace(/^\/(?=[a-z]:[\\/])/i,'');
  if (/^[\\/]{2}|(^|[\\/])\.\.([\\/]|$)/.test(path) ||
      (path.includes(':') && !/^[a-z]:[\\/]/i.test(path)) || !types.has(extname(path).slice(1).toLowerCase())) return;
  const file = resolve(cwd,path);
  if (!contains(cwd,file) || !relative(cwd,file) || relative(cwd,file).split(sep).some(part=>blocked.test(part))) return;
  // A loose desktop chat can have the user profile itself as its cwd. Never descend into it.
  if (samePath(cwd,home)) {
    if (!samePath(dirname(file),home)) return;
  } else if (!writableDirectory(cwd)) return;
  return file;
}

async function checkedStat(entry) {
  const {cwd,file,start,end}=entry;
  if (!samePath(await realpath(cwd),cwd)) throw unavailable();
  let part=cwd;
  for (const name of relative(cwd,file).split(sep)) {
    part=resolve(part,name);
    const stat=await lstat(part,{bigint:true});
    if (stat.isSymbolicLink() || (part!==file && !stat.isDirectory())) throw unavailable();
    if (part===file) {
      if (!stat.isFile() || stat.nlink!==1n || !stat.ino || !samePath(await realpath(file),file) ||
          stat.mtimeMs<start || stat.mtimeMs>end || (samePath(cwd,home) && stat.birthtimeMs<start)) throw unavailable();
      if (stat.size>limit) throw bad(413,'文件超过 32 MB，请在电脑上打开。');
      return stat;
    }
  }
  throw unavailable();
}
const matches=(a,b)=>a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && b.nlink===1n;

// The paired client gets references, never a path-based file reader. Only index
// completed assistant replies, and verify the file again on the opened handle.
export function phoneOutputs() {
  const entries=new Map();
  return {
    clear:()=>entries.clear(),
    index(thread,turns) {
      const cwd=cleanPath(thread.cwd);
      if (!cwd) return;
      for (const turn of turns) {
        if (turn.status!=='completed' || !Number.isSafeInteger(turn.startedAt) ||
            !Number.isSafeInteger(turn.completedAt) || turn.completedAt<turn.startedAt) continue;
        for (const item of turn.items) {
          if (item.type!=='agentMessage' || item.phase==='commentary' || !item.text) continue;
          const refs=[];
          for(const block of md.parse(item.text.slice(0,40000),{})) {
            for(const token of block.children || []) {
              if(refs.length>=32) break;
              const href=token.type==='link_open'?token.attrGet('href'):token.type==='image'?token.attrGet('src'):
                token.type==='code_inline'?token.content:null;
              const file=candidate(cwd,href);
              if(!file || refs.some(r=>r.href===href)) continue;
              const key=stableKey(JSON.stringify([thread.id,turn.id,item.id,file]));
              const entry={threadId:thread.id,cwd,file,start:turn.startedAt*1000,end:(turn.completedAt+1)*1000};
              entries.delete(key);
              if(entries.size>=2048) entries.delete(entries.keys().next().value);
              entries.set(key,entry);
              refs.push({key,name:basename(file),href});
            }
          }
          if(refs.length) item.outputs=refs;
        }
      }
    },
    async read(thread,key) {
      const entry=entries.get(key);
      if (!entry || thread.id!==entry.threadId || !samePath(entry.cwd,thread.cwd)) throw unavailable();
      let handle;
      try {
        const stat=await checkedStat(entry);
        handle=await open(entry.file,'r');
        if (!matches(stat,await handle.stat({bigint:true}))) throw unavailable();
        const data=Buffer.alloc(Number(stat.size));
        let offset=0;
        while (offset<data.length) {
          const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
          if(!bytesRead) throw unavailable();
          offset+=bytesRead;
        }
        if (!matches(stat,await handle.stat({bigint:true})) || !matches(stat,await checkedStat(entry))) throw unavailable();
        return {name:basename(entry.file),bytes:data};
      } catch(error) {
        if(error.status) throw error;
        if(error.code==='ENOENT') throw bad(404,'电脑上找不到这份输出，可能已被移动或删除。');
        throw unavailable();
      } finally { await handle?.close(); }
    }
  };
}
