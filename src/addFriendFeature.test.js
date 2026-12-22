import assert from "node:assert/strict";
import test from "node:test";
import { generateInvitePayload, parseInvitePayload, saveFriend, getFriends, removeFriend, findFriendByPeerId } from "./friendsStore.js";
const mock = new Map();
globalThis.localStorage = { getItem: k=>mock.get(k)??null, setItem: (k,v)=>mock.set(k,String(v)), removeItem:k=>mock.delete(k) };

test("ally invite round-trips the live address without profile metadata", () => {
  const invite=generateInvitePayload("pl-live-address","https://privatelink.network");
  assert.deepEqual(parseInvitePayload(invite.url),{id:"pl-live-address"});
  assert.deepEqual(parseInvitePayload(invite.token),{id:"pl-live-address"});
});
test("adding and re-adding an ally preserves a local alias", () => {
  mock.clear();
  const id="pl-war-machine";
  assert.equal(saveFriend("tony",{id,displayName:"War Machine"}).displayName,"War Machine");
  assert.equal(saveFriend("tony",parseInvitePayload(generateInvitePayload(id).token)).displayName,"War Machine");
  assert.equal(getFriends("tony").length,1);
  assert.equal(findFriendByPeerId("tony",id).displayName,"War Machine");
});
test("local alias updates by ID rather than an untrusted claimed fingerprint", () => {
  mock.clear();
  saveFriend("tony",{id:"pl-one",displayName:"Jarvis",fingerprint:"claim"});
  saveFriend("tony",{id:"pl-two",displayName:"Vision",fingerprint:"claim"});
  assert.equal(getFriends("tony").length,2);
  saveFriend("tony",{id:"pl-one",displayName:"New name"});
  assert.equal(findFriendByPeerId("tony","pl-one").displayName,"New name");
});
test("contact storage scopes user accounts", () => {
  mock.clear();
  saveFriend("steve",{id:"pl-sam"});
  assert.equal(getFriends("bucky").length,0);
  assert.equal(getFriends("steve").length,1);
});
test("self-add compares the actual temporary routing ID; stored contacts can be removed", () => {
  mock.clear();
  const own="pl-temporary";
  assert.equal(parseInvitePayload(generateInvitePayload(own).token).id,own);
  const parsed=parseInvitePayload(generateInvitePayload("pl-other").url);
  assert.notEqual(parsed.id,own);
  assert.ok(saveFriend("bruce",parsed));
  assert.equal(removeFriend("bruce",parsed.id).length,0);
});
test("malformed records and invite fields are rejected", () => {
  assert.equal(parseInvitePayload(""),null);
  assert.equal(parseInvitePayload(null),null);
  assert.equal(parseInvitePayload("https://privatelink.network#invite=bad_data!"),null);
  assert.equal(saveFriend("user1",null),null);
  assert.equal(saveFriend("user1",{id:""}),null);
});
