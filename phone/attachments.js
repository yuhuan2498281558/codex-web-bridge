'use strict';
// The browser retains the File objects, never a local path or a persistent copy.
Object.assign(window.handset, (() => {
  const drafts=new Map();
  let queued, previews=[], tray, warning, rendered, accepted, pickerKey;
  const items=()=>drafts.get(draftKey()) || [];
  const attachmentKey=()=>items().map(item=>item.id).join(',');
  const editable=()=>!state.pending && !$('prompt').disabled && !$('prompt').readOnly && !$('phone-confirm').open;
  const image=file=>/\.(png|jpe?g|gif|webp)$/i.test(file.name);
  const blocked=()=>selectedModel()?.images===false && items().some(item=>image(item.file));
  function renderAttachments() {
    if (!tray) return;
    const key=attachmentKey();
    if (rendered!==key) {
      for (const url of previews) URL.revokeObjectURL(url);
      previews=[];
      rendered=key;
      tray.replaceChildren();
      for (const item of items()) {
        const {file}=item;
        const chip=make('div',undefined,'attachment-chip');
        chip.title=file.name;
        if (image(file) && URL.createObjectURL) {
          const img=make('img');
          img.alt=file.name;
          previews.push(img.src=URL.createObjectURL(file));
          chip.append(img);
        } else {
          const name=make('div');
          name.append(make('strong',file.name),make('small',file.size>=1048576 ?
            (file.size/1048576).toFixed(1)+' MB' : Math.ceil(file.size/1024)+' KB'));
          chip.append(icon('attach'),name);
        }
        const remove=actionButton('移除 '+file.name,'close','',()=>{
          if (!editable()) return;
          const remaining=items().filter(row=>row!==item);
          if (remaining.length) drafts.set(draftKey(),remaining);
          else drafts.delete(draftKey());
          note();controls();fitPrompt();
        });
        remove.querySelector('span').className='sr';
        chip.append(remove);
        tray.append(chip);
      }
      show(tray,!!key);
      tray.closest('.entry-row').classList.toggle('has-files',!!key);
      tray.scrollLeft=tray.scrollWidth;
    }
    for (const button of tray.querySelectorAll('button')) button.disabled=!editable();
    show(warning,blocked());
  }
  function addFiles(files,source) {
    if (!editable() || !files.length) return;
    const existing=items();
    if (files.length+existing.length>6 ||
        [...existing.map(item=>item.file),...files].reduce((n,f)=>n+f.size,0)>16*1024*1024)
      return note('每条消息最多 6 个附件，合计不超过 16 MB。');
    for (const file of files) {
      if (!file.size) return note('不能添加空文件。');
      if (file.name.length>160 || /^[.\s]|[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[. ]$/u.test(file.name))
        return note('文件名太长或含有特殊字符，请重命名后再试。');
      if ((source==='photo'||source==='camera') && !image(file))
        return note('请使用 JPG、PNG、WebP 或 GIF 图片。');
      if (!accepted.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase()))
        return note('不支持该文件格式。可添加图片、PDF、Office 文档、文本、代码或 ZIP。');
    }
    drafts.set(draftKey(),existing.concat(files.map(file=>({file,id:crypto.randomUUID()}))));
    note();controls();fitPrompt();
  }
  function initAttachments() {
    const prompt=$('prompt'), tools=$('tools');
    tray=make('div',undefined,'attachment-strip');
    tray.setAttribute('role','group');
    tray.setAttribute('aria-label','待发送的附件');
    tray.hidden=true;
    prompt.before(tray);
    warning=make('div','当前模型不支持图片，请切换模型或移除图片。','attachment-warning');
    warning.setAttribute('role','status');
    warning.hidden=true;
    $('notice').before(warning);
    tools.title='添加附件或使用常用操作';
    tools.setAttribute('aria-label',tools.title);
    accepted=new Set($('attach-file').accept.split(','));
    for (const source of ['camera','photo','file']) {
      const input=$('attach-'+source);
      input.onchange=()=>{
        const files=Array.from(input.files);
        input.value='';
        if (pickerKey===draftKey()) addFiles(files,source);
        else note('已切换对话，请在当前对话重新选择附件。');
      };
    }
    prompt.addEventListener('paste',event=>{
      if (!event.clipboardData?.files.length) return;
      event.preventDefault();
      addFiles(Array.from(event.clipboardData.files));
    });
    const row=prompt.closest('.entry-row');
    row.addEventListener('dragover',event=>{
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    row.addEventListener('drop',event=>{
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      addFiles(Array.from(event.dataTransfer.files));
    });
  }
  function buildAttachmentMenu(menu) {
    const main=make('div',undefined,'attachment-actions'), more=make('div',undefined,'attachment-more');
    more.append(...menu.children);
    const change=(next,focus=true)=>{
      show(main,!next);show(more,next);
      menu.scrollTop=0;
      fitMenu();
      if (focus) (next ? back : expand).focus({preventScroll:true});
    };
    const back=actionButton('返回','right','attachment-back',()=>change(false));
    more.prepend(back);
    for (const [id,label,glyph] of [['camera','拍照','camera'],['photo','照片','photo'],['file','文件','attach']]) {
      const button=actionButton(label,glyph,'pick-'+id,()=>{
        if (!editable()) return;
        closeMenu();
        pickerKey=draftKey();
        $('attach-'+id).click();
      });
      main.append(button);
    }
    const expand=actionButton('更多操作','grid','',()=>change(true));
    main.append(expand);
    more.hidden=true;
    menu.append(main,more);
    $('tools').addEventListener('click',()=>change(false,false),true);
  }
  function sentAttachments(requestId,waiting) {
    queued=waiting && items().length ? {requestId,key:draftKey(),items:items()} : undefined;
    drafts.delete(draftKey());
  }
  function restoreAttachments(delivery) {
    if (!delivery || !queued || delivery.requestId!==queued.requestId || queued.key!==draftKey()) return false;
    if (delivery.phase!=='sent') drafts.set(queued.key,queued.items);
    queued=undefined;
    return true;
  }
  return {initAttachments,buildAttachmentMenu,renderAttachments,attachmentKey,blockedImages:blocked,
    selectedFiles:()=>items().map(item=>item.file),sentAttachments,restoreAttachments};
})());
