import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { issueTurnCredentials, issueCloudflareCredentials, createTurnHandler } from "../server/turnCredentials.js";
import { loadRelayConfig, getRoutingId, createRoutingId } from "./peerConfig.js";
import { isRelayConnection, TURN_TTL_SECONDS } from "./relayPolicy.js";

const secret="synthetic-test-secret-not-for-deployment-1234";
const env={TURN_ISSUER_ENABLED:"true",TURN_ALLOWED_ORIGIN:"https://private.example",TURN_URLS:"turns:relay.example:5349?transport=tcp",TURN_SHARED_SECRET:secret};

test("server issues expiring anonymous coturn REST credentials, no private metadata or secret", () => {
  const now=Date.now(), a=issueTurnCredentials(env,now), b=issueTurnCredentials(env,now);
  assert.equal(a.expiresAt, (Math.floor(now/1000)+TURN_TTL_SECONDS)*1000);
  assert.equal(a.credential,createHmac("sha1",secret).update(a.username).digest("base64"));
  assert.notEqual(a.username,b.username);
  assert.deepEqual(Object.keys(a).sort(),["credential","expiresAt","urls","username"]);
  assert.ok(!JSON.stringify(a).includes(secret));
  assert.throws(()=>issueTurnCredentials({...env,TURN_URLS:"stun:stun.example:19302"}));
  assert.throws(()=>issueTurnCredentials({...env,TURN_ISSUER_ENABLED:"false"}));
  assert.throws(()=>issueTurnCredentials({...env,TURN_SHARED_SECRET:"short"}));
  assert.throws(()=>issueTurnCredentials({...env,TURN_SHARED_SECRET:"replace-with-a-long-random-coturn-secret"}));
});
test("issuer accepts same-origin POST only and never caches credentials", async () => {
  const handler=createTurnHandler(env);
  const request=async (method,origin,site="same-origin")=>{
    const headers={}; let body;
    const res={setHeader:(name,value)=>headers[name]=value,end:value=>{body=JSON.parse(value);}};
    await handler({method,headers:{origin,"sec-fetch-site":site}},res);
    return {status:res.statusCode,headers,body};
  };
  assert.equal((await request("GET",env.TURN_ALLOWED_ORIGIN)).status,405);
  assert.equal((await request("POST","https://other.example")).status,403);
  assert.equal((await request("POST",env.TURN_ALLOWED_ORIGIN,"cross-site")).status,403);
  const ok=await request("POST",env.TURN_ALLOWED_ORIGIN);
  assert.equal(ok.status,200);
  assert.match(ok.headers["Cache-Control"],/no-store/);
  assert.ok(!Object.keys(ok.headers).some(k=>k.toLowerCase().startsWith("access-control-")));
});

const cloudEnv = { TURN_PROVIDER:"cloudflare", TURN_ISSUER_ENABLED:"true", TURN_ALLOWED_ORIGIN:env.TURN_ALLOWED_ORIGIN,
  TURN_KEY_ID:"0123456789abcdef0123456789abcdef", TURN_KEY_API_TOKEN:"synthetic-test-turn-key-secret-111111111" };
const cloudServer = { urls:["stun:stun.cloudflare.com:3478","turn:turn.cloudflare.com:3478?transport=udp",
  "turns:turn.cloudflare.com:5349?transport=tcp","turns:turn.cloudflare.com:443?transport=tcp"],
  username:"opaque.cloud-credential", credential:"aabbccddeeff00112233445566778899" };
test("Cloudflare issues short-lived credentials server-side and only passes known TLS URLs", async () => {
  const now=Date.now();
  const data=await issueCloudflareCredentials(cloudEnv,{now:()=>now,fetchImpl:async(url,options)=>{
    assert.equal(url,"https://rtc.live.cloudflare.com/v1/turn/keys/"+cloudEnv.TURN_KEY_ID+"/credentials/generate-ice-servers");
    assert.equal(options.headers.Authorization,"Bearer "+cloudEnv.TURN_KEY_API_TOKEN);
    assert.equal(options.method,"POST");
    assert.equal(options.redirect,"error");
    assert.equal(options.signal.aborted,false);
    assert.deepEqual(JSON.parse(options.body),{ttl:TURN_TTL_SECONDS});
    return {status:201,json:async()=>({iceServers:[{urls:["stun:stun.cloudflare.com:3478"]}, cloudServer]})};
  }});
  assert.equal(data.provider,"cloudflare");
  assert.equal(data.expiresAt,(Math.floor(now/1000)+TURN_TTL_SECONDS)*1000);
  assert.deepEqual(data.urls,["turns:turn.cloudflare.com:443?transport=tcp","turns:turn.cloudflare.com:5349?transport=tcp"]);
  assert.ok(!JSON.stringify(data).includes(cloudEnv.TURN_KEY_API_TOKEN));
  const config=await loadRelayConfig({now:()=>now,fetchImpl:async()=>({ok:true,json:async()=>data})});
  assert.equal(config.options.config.iceTransportPolicy,"relay");
  assert.equal(config.options.config.iceServers[0].username,cloudServer.username);
  for(const invalid of [{...data,urls:["turns:other.example:443?transport=tcp"]},{...data,username:"bad\nuser"},
    {...data,credential:"short"},{...data,provider:"unknown"},{...data,expiresAt:now-1}]) {
    await assert.rejects(loadRelayConfig({now:()=>now,fetchImpl:async()=>({ok:true,json:async()=>invalid})}));
  }
});
test("Cloudflare errors or invalid responses do not fall back, leak secrets or issue credentials", async () => {
  for (const result of [{status:401},{status:429},{status:201,json:async()=>({iceServers:[{
    ...cloudServer,urls:["turn:turn.cloudflare.com:3478?transport=udp","turns:untrusted.example:443?transport=tcp"]
  }]})},{status:201,json:async()=>({iceServers:[{...cloudServer,credential:"short"}]})}]) {
    await assert.rejects(issueCloudflareCredentials(cloudEnv,{fetchImpl:async()=>result}));
  }
  let calls=0;
  const handler=createTurnHandler({...cloudEnv,TURN_SHARED_SECRET:secret,TURN_URLS:env.TURN_URLS},{
    fetchImpl:async()=>{calls++;throw new Error(cloudEnv.TURN_KEY_API_TOKEN);}
  });
  const request=async origin=>{
    let body; const res={setHeader:()=>{},end:value=>{body=JSON.parse(value);}};
    await handler({method:"POST",headers:{origin}},res);
    return {status:res.statusCode,body};
  };
  assert.equal((await request("https://other.example")).status,403);
  assert.equal(calls,0);
  const failure=await request(cloudEnv.TURN_ALLOWED_ORIGIN);
  assert.equal(failure.status,503);
  assert.deepEqual(failure.body,{error:"Private relay unavailable"});
  assert.equal(calls,1);
  await assert.rejects(issueCloudflareCredentials({...cloudEnv,TURN_KEY_ID:"not-a-turn-key"},{fetchImpl:async()=>{throw new Error("Unexpected fetch");}}),/not configured/);
});
test("client only returns secure relay options from valid runtime data", async () => {
  const now=Date.now(), data=issueTurnCredentials(env,now);
  const config=await loadRelayConfig({now:()=>now,fetchImpl:async(url,options)=>{
    assert.equal(url,"/api/turn-credentials");
    assert.equal(options.method,"POST");
    assert.equal(options.cache,"no-store");
    assert.equal(options.credentials,"omit");
    return {ok:true,json:async()=>data};
  }});
  assert.equal(config.options.secure,true);
  assert.equal(config.options.config.iceTransportPolicy,"relay");
  assert.deepEqual(config.options.config.iceServers[0].urls,data.urls);
  assert.equal(isRelayConnection({peerConnection:{getConfiguration:()=>config.options.config}}),true);
  assert.equal(isRelayConnection({peerConnection:{getConfiguration:()=>({...config.options.config,iceTransportPolicy:"all"})}}),false);
  assert.equal(isRelayConnection({peerConnection:{getConfiguration:()=>({...config.options.config,iceServers:[{urls:"stun:example"}]})}}),false);
  assert.equal(isRelayConnection({}),false);
});
test("missing, malformed, expired and non-TLS relay responses fail closed", async () => {
  const now=Date.now(), data=issueTurnCredentials(env,now);
  for(const response of [
    {ok:false},
    {ok:true,json:async()=>({...data,urls:["turn:insecure.example:3478"]})},
    {ok:true,json:async()=>({...data,credential:"missing"})},
    {ok:true,json:async()=>({...data,expiresAt:now-1})},
    {ok:true,json:async()=>({...data,signal:{host:"https://wrong.example",port:443,path:"/"}})},
  ]) await assert.rejects(loadRelayConfig({now:()=>now,fetchImpl:async()=>response}));
});
test("stable routing address is random and independent of local profile ID", () => {
  const map=new Map([["privatelink_local_user",JSON.stringify({userId:"private-profile"})]]);
  const old=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v)}});
  try {
    const id=getRoutingId();
    assert.match(id,/^pl-[0-9a-f]{32}$/);
    assert.ok(!id.includes("private-profile"));
    assert.equal(getRoutingId(),id);
    assert.notEqual(createRoutingId(),id);
    assert.notEqual(createRoutingId(),createRoutingId());
  } finally { if(old) Object.defineProperty(globalThis,"localStorage",old); else delete globalThis.localStorage; }
});
