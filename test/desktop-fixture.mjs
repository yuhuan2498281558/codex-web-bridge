// Isolated pairing only. The distributable is imported from the throwaway test directory.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
const load = name => import(pathToFileURL(join(process.cwd(), 'app', 'phone', name + '.mjs')));
const { phoneServers } = await load('server');
const { phoneControl } = await load('control');
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
listener.close(); await once(listener, 'close');
const address = 'https://phone.example.com:35445', localAddress = 'http://127.0.0.1:' + port;
const {admin,gateway} = phoneServers({phone:phoneControl(),agent:{},address,localAddress});
admin.listen(port, '127.0.0.1');
gateway.listen(0, '127.0.0.1');
await Promise.all([once(admin,'listening'),once(gateway,'listening')]);
console.log(localAddress);
for await (const line of createInterface({input:process.stdin})) {
  if (!/^[0-9]{8}$/.test(line)) break;
  const { publicKey }=generateKeyPairSync('ec',{namedCurve:'P-256'});
  const body=JSON.stringify({code:line,spki:publicKey.export({type:'spki',format:'der'}).toString('base64')});
  const req=request({host:'127.0.0.1',port:gateway.address().port,method:'POST',path:'/pair',
    headers:{Host:new URL(address).host,Origin:address,'X-Codex-Phone':'1','Content-Type':'application/json'}});
  req.end(body);
  const [response]=await once(req,'response');
  let result='';
  for await (const part of response) result+=part;
  console.log(JSON.parse(result).pending || 'pair failed');
}
for(const server of [admin,gateway]){server.close();server.closeAllConnections();}
