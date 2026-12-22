import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { issueTurnCredentials, createTurnHandler } from "../server/turnCredentials.js";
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
test("issuer accepts same-origin POST only and never caches credentials", () => {
  const handler=createTurnHandler(env);
  const request=(method,origin,site="same-origin")=>{
    const headers={}; let body;
    const res={setHeader:(name,value)=>headers[name]=value,end:value=>{body=JSON.parse(value);}};
    handler({method,headers:{origin,"sec-fetch-site":site}},res);
    return {status:res.statusCode,headers,body};
  };
  assert.equal(request("GET",env.TURN_ALLOWED_ORIGIN).status,405);
  assert.equal(request("POST","https://other.example").status,403);
  assert.equal(request("POST",env.TURN_ALLOWED_ORIGIN,"cross-site").status,403);
  const ok=request("POST",env.TURN_ALLOWED_ORIGIN);
  assert.equal(ok.status,200);
  assert.match(ok.headers["Cache-Control"],/no-store/);
  assert.ok(!Object.keys(ok.headers).some(k=>k.toLowerCase().startsWith("access-control-")));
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
