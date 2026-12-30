// Contratos do FORMI com as bibliotecas de e-mail e de leitura de requisições. Tudo local, com dados fictícios.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const zlib=require('node:zlib');
const fs=require('node:fs');
const path=require('node:path');
const request=require('supertest');
const {createTestPool}=require('./pool');
const {createApp}=require('../server');
const {createMailer}=require('../mail');

/** Servidor SMTP mínimo, só neste computador, que guarda o que recebeu. */
async function smtpServer(refuse=false){
  const messages=[];
  const server=net.createServer(socket=>{
    let buffer='',data=false,current={to:[]};
    const say=line=>socket.write(line+'\r\n');
    socket.on('error',()=>{});
    say('220 teste ESMTP');
    socket.on('data',chunk=>{
      buffer+=chunk.toString('utf8');
      for(;;){
        if(data){
          const end=buffer.indexOf('\r\n.\r\n');
          if(end<0)return;
          current.body=buffer.slice(0,end);buffer=buffer.slice(end+5);data=false;
          messages.push(current);current={to:[]};say('250 recebido');continue;
        }
        const end=buffer.indexOf('\r\n');
        if(end<0)return;
        const line=buffer.slice(0,end);buffer=buffer.slice(end+2);
        if(/^EHLO/i.test(line)){say('250-teste');say('250 AUTH PLAIN');}
        else if(/^AUTH PLAIN/i.test(line)){current.auth=true;say('235 ok');}
        else if(/^MAIL FROM/i.test(line)){current.from=line;say('250 ok');}
        else if(/^RCPT TO/i.test(line)){if(refuse){say('550 recusado');}else{current.to.push(line.match(/<(.*)>/)[1]);say('250 ok');}}
        else if(/^DATA/i.test(line)){data=true;say('354 envie');}
        else if(/^QUIT/i.test(line)){say('221 tchau');socket.end();}
        else say('250 ok');
      }
    });
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return {messages,port:server.address().port,close:()=>new Promise(done=>server.close(done))};
}
const mailEnv=port=>({NODE_ENV:'test',MAIL_MODE:'smtp',SMTP_HOST:'127.0.0.1',SMTP_PORT:String(port),SMTP_SECURE:'false',SMTP_USER:'usuario-ficticio',SMTP_PASS:'senha-ficticia',MAIL_FROM:'FORMI <nao-responda@example.com>'});

test('e-mail: autentica, entrega ao destinatário certo e preserva acentos e link',async()=>{
  const smtp=await smtpServer();
  try{
    await createMailer(mailEnv(smtp.port))('pessoa@example.com','verificar','http://localhost:3000/?verificar=token-ficticio');
    assert.equal(smtp.messages.length,1);
    const [message]=smtp.messages;
    assert.equal(message.auth,true);
    assert.deepEqual(message.to,['pessoa@example.com']);
    assert.match(message.from,/<nao-responda@example\.com>/);
    assert.match(message.body,/^From: FORMI <nao-responda@example\.com>/m);
    const encoded=/Content-Transfer-Encoding: (\S+)/i.exec(message.body)?.[1].toLowerCase();
    const raw=message.body.slice(message.body.indexOf('\r\n\r\n')+4);
    const text=encoded==='base64'?Buffer.from(raw,'base64').toString('utf8')
      :encoded==='quoted-printable'?Buffer.from(raw.replace(/=\r\n/g,'').replace(/=([0-9A-F]{2})/g,(_,h)=>String.fromCharCode(parseInt(h,16))),'latin1').toString('utf8'):raw;
    assert.match(text,/http:\/\/localhost:3000\/\?verificar=token-ficticio/);
    assert.match(text,/só pode ser utilizado uma vez/);
  }finally{await smtp.close();}
});

test('e-mail: recusa do servidor chega a quem chamou',async()=>{
  const smtp=await smtpServer(true);
  try{
    await assert.rejects(createMailer(mailEnv(smtp.port))('pessoa@example.com','redefinir','http://localhost:3000/'),{code:'EENVELOPE'});
    assert.equal(smtp.messages.length,0);
  }finally{await smtp.close();}
});

test('requisições: JSON comprimido, inválido e grande demais têm a resposta esperada, e a aplicação continua no ar',async()=>{
  const pool=await createTestPool();
  await pool.db.exec(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
  await pool.db.exec(fs.readFileSync(path.join(__dirname,'../crm-schema.sql'),'utf8'));
  const app=createApp({pool,env:{NODE_ENV:'test',SESSION_SECRET:'x'.repeat(64),APP_URL:'http://localhost:3000'},sendMail:async()=>{}});
  const send=(body,headers={})=>{const q=request(app).post('/api/auth/login').set('Content-Type','application/json');for(const [k,v] of Object.entries(headers))q.set(k,v);return q.serialize(x=>x).send(body);};
  try{
    const valid=JSON.stringify({email:'pessoa@example.com',senha:'senha-ficticia'});
    const plain=await send(valid);
    const gzip=await send(zlib.gzipSync(valid),{'Content-Encoding':'gzip'});
    assert.equal(gzip.status,plain.status);
    assert.deepEqual(gzip.body,plain.body);
    assert.ok((await send('{"email":')).status>=400);
    assert.ok((await send(Buffer.from('isto não é gzip'),{'Content-Encoding':'gzip'})).status>=400);
    assert.ok((await send(JSON.stringify({email:'a'.repeat(4*1024*1024+1)}))).status>=400);
    assert.equal((await request(app).get('/healthz')).status,200);
  }finally{await pool.end();}
});
