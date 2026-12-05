/* Dustline Tactics - multiplayer server.
   Serves the game's files and relays live messages between players' devices. The host's device still runs the battle;
   this server only passes messages along inside a "room" (everyone in the same room can see each other's open matches).
   Run: npm install && npm start   (PORT defaults to 10000; Render sets it for you) */
const http=require('http'),fs=require('fs'),path=require('path'),zlib=require('zlib');
const {WebSocketServer}=require('ws');
const PORT=+process.env.PORT||10000,ROOT=path.join(__dirname,'public');
const LIM={msgBytes:16384,perSec:60,roomSize:64,rooms:500,presBytes:1024,perIp:8,bytesPerSec:160000,keyKeepMs:600000};
const TYPES={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.mp3':'audio/mpeg','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.ico':'image/x-icon','.webmanifest':'application/manifest+json','.txt':'text/plain','.ttf':'font/ttf'};
/* ---- files ---- (gzipped copies are kept in memory, so the big page is not compressed again on every visit) */
const GZ=new Map(),REP=new Map();
const server=http.createServer((req,res)=>{
  let u,p;try{u=new URL(req.url,'http://x');p=decodeURIComponent(u.pathname);}catch(e){res.writeHead(400,{'content-type':'text/plain'});return res.end('bad request');}
  if(p.includes('\0')){res.writeHead(400,{'content-type':'text/plain'});return res.end('bad request');}
  /* player reports (App Store guideline 1.2): written to the server log, at most 5 a minute from one address */
  if(p==='/report'&&req.method==='POST'){const ip=ipOf(req),now=Date.now(),r=REP.get(ip)||{n:0,t:now};if(now-r.t>60000){r.n=0;r.t=now;}r.n++;REP.set(ip,r);
    let body='';req.on('data',d=>{body+=d;if(body.length>2048)req.destroy();});
    req.on('end',()=>{if(r.n<=5){let o={};try{o=JSON.parse(body);}catch(e){}const c=v=>String(v==null?'':v).replace(/[^\x20-\x7e]/g,'').slice(0,24);
      console.log('REPORT '+new Date().toISOString()+' name="'+c(o.nm)+'" match='+c(o.code)+' by="'+c(o.by)+'" version='+c(o.v));}
      res.writeHead(204,{'access-control-allow-origin':'*'});res.end();});return;}
  if(p==='/health'){res.writeHead(200,{'content-type':'text/plain'});return res.end('ok rooms='+rooms.size+' players='+wss.clients.size);}
  if(p.endsWith('/'))p+='index.html';
  const f=path.normalize(path.join(ROOT,p));if(f!==ROOT&&!f.startsWith(ROOT+path.sep)){res.writeHead(403);return res.end();}
  fs.stat(f,(e,st)=>{if(e||!st.isFile()){res.writeHead(404,{'content-type':'text/plain'});return res.end('not found');}
    const ext=path.extname(f).toLowerCase(),type=TYPES[ext]||'application/octet-stream',big=ext==='.mp3';
    const fresh=ext==='.html'||ext==='.webmanifest'||p==='/sw.js';const h={'content-type':type,'cache-control':fresh?'no-cache':'public, max-age=86400'};if(p==='/sw.js')h['service-worker-allowed']='/';
    const gz=!big&&/\bgzip\b/.test(req.headers['accept-encoding']||'');
    if(gz){h['content-encoding']='gzip';h['vary']='accept-encoding';const k=f+'|'+st.mtimeMs,c=GZ.get(k);
      if(c){h['content-length']=c.length;res.writeHead(200,h);return res.end(req.method==='HEAD'?undefined:c);}
      fs.readFile(f,(e2,raw)=>{if(e2){res.writeHead(500);return res.end();}zlib.gzip(raw,(e3,z)=>{if(e3){res.writeHead(500);return res.end();}
        for(const kk of GZ.keys())if(kk.startsWith(f+'|'))GZ.delete(kk);GZ.set(k,z);h['content-length']=z.length;res.writeHead(200,h);res.end(req.method==='HEAD'?undefined:z);});});}
    else{h['content-length']=st.size;res.writeHead(200,h);if(req.method==='HEAD')return res.end();fs.createReadStream(f).pipe(res);}});});
/* ---- rooms ---- */
const rooms=new Map(),perIp=new Map();let nextId=1;
/* the last address in x-forwarded-for is the one Render's proxy added (earlier ones can be made up by the client) */
const ipOf=req=>{const x=(req.headers['x-forwarded-for']||'').split(',').map(v=>v.trim()).filter(Boolean);return x.length?x[x.length-1]:(req.socket.remoteAddress||'?');};
const wss=new WebSocketServer({server,path:'/ws',maxPayload:LIM.msgBytes});
const send=(ws,o)=>{if(ws.readyState===1)ws.send(typeof o==='string'?o:JSON.stringify(o));};
const others=(ws,o)=>{const s=JSON.stringify(o);for(const c of ws.room.members)if(c!==ws)send(c,s);};
wss.on('connection',(ws,req)=>{
  let u;try{u=new URL(req.url,'http://x');}catch(e){ws.close(1008,'bad request');return;}
  const ip=ipOf(req);if((perIp.get(ip)||0)>=LIM.perIp){ws.close(1013,'too many connections');return;}const name=(u.searchParams.get('room')||'main').toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,24)||'main';
  let room=rooms.get(name);if(!room){if(rooms.size>=LIM.rooms){ws.close(1013,'server full');return;}room={name,members:new Set(),keys:new Map()};rooms.set(name,room);}
  if(room.members.size>=LIM.roomSize){ws.close(1013,'room full');return;}
  /* a device keeps its id when it reconnects, so a match carries on as if nothing happened. The id is only handed back to the device
     that first used it: it must bring the same private key (k), which is never sent to anyone else. */
  const want=(u.searchParams.get('id')||'').toLowerCase(),key=(u.searchParams.get('k')||'').slice(0,40);
  const now0=Date.now();for(const [kid,kv] of room.keys)if(kv.gone&&now0-kv.gone>LIM.keyKeepMs)room.keys.delete(kid);
  const held=room.keys.get(want),okId=/^[a-z0-9]{6,20}$/.test(want)&&key.length>=10&&(!held||held.k===key);
  if(okId)for(const c of room.members)if(c.id===want){c.stale=true;room.members.delete(c);try{c.terminate();}catch(e){}}   // its old line, not yet noticed as dropped
  ws.id=okId?want:'p'+(nextId++).toString(36)+Math.random().toString(36).slice(2,6);if(okId)room.keys.set(want,{k:key,gone:0});
  ws.room=room;ws.pres={};ws.alive=true;ws.tok=LIM.perSec;ws.tt=Date.now();ws.bt=LIM.bytesPerSec;ws.ip=ip;perIp.set(ip,(perIp.get(ip)||0)+1);
  room.members.add(ws);
  send(ws,{t:'hello',id:ws.id,peers:[...room.members].filter(c=>c!==ws).map(c=>({peer:c.id,p:c.pres}))});
  others(ws,{t:'pres',from:ws.id,p:ws.pres,join:1});
  ws.on('pong',()=>{ws.alive=true;});
  ws.on('message',buf=>{
    const now=Date.now(),dt=now-ws.tt;ws.tok=Math.min(LIM.perSec,ws.tok+dt*LIM.perSec/1000);ws.bt=Math.min(LIM.bytesPerSec,ws.bt+dt*LIM.bytesPerSec/1000);ws.tt=now;
    if(ws.tok<1||ws.bt<buf.length)return;ws.tok--;ws.bt-=buf.length;   // over the message or byte rate: dropped, like the Claude room
    let m;try{m=JSON.parse(buf);}catch(e){return;}if(!m||typeof m!=='object')return;
    if(m.t==='emit'&&typeof m.topic==='string'&&m.topic.length<=16)others(ws,{t:'emit',topic:m.topic,data:m.data,from:ws.id});
    else if(m.t==='pres'&&m.p&&typeof m.p==='object'){const np=Object.assign({},ws.pres);for(const k in m.p){if(m.p[k]===null)delete np[k];else np[k]=m.p[k];}
      if(JSON.stringify(np).length<=LIM.presBytes){ws.pres=np;others(ws,{t:'pres',from:ws.id,p:np});}}
    else if(m.t==='ping')send(ws,{t:'pong'});});
  ws.on('close',()=>{const n=(perIp.get(ws.ip)||1)-1;if(n>0)perIp.set(ws.ip,n);else perIp.delete(ws.ip);const kv=room.keys.get(ws.id);if(kv&&!ws.stale)kv.gone=Date.now();room.members.delete(ws);if(!ws.stale)others(ws,{t:'bye',from:ws.id});if(!room.members.size&&![...room.keys.values()].some(kv=>!kv.gone||Date.now()-kv.gone<LIM.keyKeepMs))rooms.delete(room.name);});
  ws.on('error',()=>{});});
setInterval(()=>{for(const ws of wss.clients){if(!ws.alive){ws.terminate();continue;}ws.alive=false;try{ws.ping();}catch(e){}}
  const now=Date.now();for(const [ip,r] of REP)if(now-r.t>120000)REP.delete(ip);for(const [n,r] of rooms){for(const [kid,kv] of r.keys)if(kv.gone&&now-kv.gone>LIM.keyKeepMs)r.keys.delete(kid);if(!r.members.size&&!r.keys.size)rooms.delete(n);}},25000);
server.listen(PORT,()=>console.log('Dustline server on port '+PORT));
