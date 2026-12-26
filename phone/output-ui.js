'use strict';
// All reads go through the registered device. Blob URLs live only while the dialog is open.
Object.assign(window.handset, (() => {
  let controller, objectUrl;
  function resetFile() {
    controller?.abort();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    $('output-save').hidden=true;
    $('output-save').removeAttribute('href');
    $('output-body').replaceChildren();
  }
  function initOutputs() {
    $('output-close').onclick=()=>$('output-panel').close();
    $('output-panel').addEventListener('close',resetFile);
  }
  function panel(title) {
    resetFile();
    $('output-title').textContent=title;
    if (!$('output-panel').open) $('output-panel').showModal();
    return $('output-body');
  }
  function outputLink(ref, label, image=false) {
    const link=make('button',undefined,image?'output-link output-image':'output-link');
    link.type='button';
    link.title='查看 '+ref.name;
    if (image) link.append(icon('book'));
    if (label) link.append(make('span',label));
    link.onclick=()=>openFile(ref);
    return link;
  }
  function listOutputs() {
    closeMenu(); closeDrawer();
    const body=panel('对话文件');
    const files=state.current.flatMap(turn=>turn.messages.flatMap(item=>item.outputs||[])).reverse();
    const seen=new Set();
    for (const ref of files) {
      if (seen.has(ref.key)) continue;
      seen.add(ref.key);
      const row=actionButton(ref.name,'book','file-row',()=>openFile(ref));
      row.append(icon('right'));
      body.append(row);
    }
    if (!files.length) body.append(make('p','当前消息中没有可查看的输出文件。'));
    if (state.cursor) body.append(make('p','返回聊天加载更早的消息，可查看之前的输出。'));
  }
  async function openFile(ref) {
    const body=panel(ref.name), save=$('output-save');
    const current=controller=new AbortController();
    const {signal}=current;
    body.append(make('p','正在从电脑读取…'));
    try {
      const response=await phone.signed(threadPath()+'/output',{key:ref.key},signal);
      if (!response.ok) throw Error((await response.json().catch(()=>({}))).error || '暂时无法打开文件。');
      if (response.headers.get('content-type')!=='application/octet-stream') throw Error('电脑返回的文件格式不正确。');
      const bytes=await response.arrayBuffer();
      if (signal.aborted) return;
      const ext=ref.name.split('.').pop().toLowerCase();
      const image={png:'png',jpg:'jpeg',jpeg:'jpeg',gif:'gif',webp:'webp',avif:'avif'}[ext];
      const type=image?'image/'+image:'application/octet-stream';
      objectUrl=URL.createObjectURL(new Blob([bytes],{type}));
      save.download=ref.name;
      save.href=objectUrl;
      save.hidden=false;
      body.replaceChildren();
      if (image) {
        const img=make('img');
        img.alt=ref.name;
        img.onerror=()=>body.replaceChildren(make('p','图片预览失败，可以下载原文件。'));
        img.src=objectUrl;
        body.append(img);
      } else if (['html','htm','svg'].includes(ext) && bytes.byteLength<=4*1024*1024) {
        const frame=make('iframe');
        frame.title=ext==='svg'?'图片预览':'HTML 预览';
        frame.setAttribute('sandbox','allow-scripts');
        frame.referrerPolicy='no-referrer';
        const source=new TextDecoder().decode(bytes);
        // An SVG opened in a tab must never acquire the workbench's origin.
        const html=ext==='svg'?'<style>body{margin:0}img{width:100%;height:100dvh;object-fit:contain}</style>'+
          '<img style="display:block" alt="图片预览" src="data:image/svg+xml,'+encodeURIComponent(source)+'">':source;
        frame.addEventListener('load',()=>{
          if (signal.aborted) return;
          const sendSize=content=>{
            if (!signal.aborted) frame.contentWindow?.postMessage({
              width:frame.clientWidth,height:frame.clientHeight,...content
            },'*');
          };
          sendSize({html});
          const observer=new ResizeObserver(()=>sendSize());
          observer.observe(frame);
          signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
        },{once:true});
        frame.src='/viewer.html';
        body.append(frame);
      } else if (['txt','md','csv','tsv'].includes(ext) && bytes.byteLength<=2*1024*1024) {
        body.append(make('pre',new TextDecoder().decode(bytes)));
      } else {
        body.append(make('p','文件已就绪，请点右上角下载后打开。'));
      }
    } catch(error) {
      if(!signal.aborted) body.replaceChildren(make('p',error.message || '读取失败，请重新打开对话后再试。'));
    }
  }
  return {initOutputs,listOutputs,outputLink};
})());
