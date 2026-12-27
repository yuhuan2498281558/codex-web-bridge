import { crc32, deflateSync } from 'node:zlib';

// Draw the project's rounded terminal mark at each Windows icon size.
const edge = (x,y,ax,ay,bx,by) => {
  const u=bx-ax,v=by-ay;
  const t=Math.max(0,Math.min(1,((x-ax)*u+(y-ay)*v)/(u*u+v*v)));
  return (x-ax-t*u)**2+(y-ay-t*v)**2;
};
function sample(x,y) {
  const a=Math.abs(x-18), b=Math.abs(y-18);
  if (!((a <= 9 && a*.57+b<=10.3) ||
        edge(a,b,0,10.3,9,5.17)<=36 || edge(a,b,9,5.17,9,0)<=36)) return 0;
  return Math.min(edge(x,y,11,13,16,18),edge(x,y,16,18,11,23),edge(x,y,19.6,23,25,23))<1.42**2 ? 255 : 23;
}
function chunk(name,data) {
  const b=Buffer.alloc(12+data.length);
  b.writeUInt32BE(data.length); b.write(name,4); data.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}
function png(n) {
  const head=Buffer.alloc(13);
  head.writeUInt32BE(n); head.writeUInt32BE(n,4); head[8]=8; head[9]=6;
  const image=Buffer.alloc(n*(4*n+1));
  for(let y=0;y<n;y++) for(let x=0;x<n;x++) {
    let alpha=0, color=0;
    for(let i=0;i<16;i++) {
      const c=sample((x+(i%4+.5)/4)*36/n,(y+((i>>2)+.5)/4)*36/n);
      if(c) {alpha++;color+=c;}
    }
    const pos=y*(4*n+1)+1+x*4;
    image.fill(Math.round(color/(alpha||1)),pos,pos+3);
    image[pos+3]=Math.round(alpha*255/16);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),
    chunk('IDAT',deflateSync(image)),chunk('IEND',Buffer.alloc(0))]);
}
export function makeIcon() {
  const sizes=[16,20,24,32,40,48,64,128,256], images=sizes.map(png);
  const head=Buffer.alloc(6+16*sizes.length);
  head.writeUInt16LE(1,2);head.writeUInt16LE(sizes.length,4);
  let offset=head.length;
  sizes.forEach((size,i)=>{
    const p=6+i*16;
    head[p]=head[p+1]=size%256;
    head.writeUInt16LE(1,p+4);head.writeUInt16LE(32,p+6);
    head.writeUInt32LE(images[i].length,p+8);head.writeUInt32LE(offset,p+12);
    offset+=images[i].length;
  });
  return Buffer.concat([head,...images]);
}
