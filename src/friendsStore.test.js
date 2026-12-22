import assert from "node:assert/strict";
import test from "node:test";
import { getFriendsStorageKey, getDeterministicPeerId, isValidFriendRecord, getFriends,
  saveFriend, removeFriend, findFriendByPeerId, generateInvitePayload, parseInvitePayload } from "./friendsStore.js";
const memory = new Map();
globalThis.localStorage = { getItem: k => memory.get(k) ?? null, setItem: (k,v) => memory.set(k,String(v)), removeItem: k=>memory.delete(k) };

test("scoped contact keys and legacy ID helper remain compatible", () => {
  assert.equal(getFriendsStorageKey("user/with@bad#chars"), "privatelink_friends_userwithbadchars");
  assert.equal(getFriendsStorageKey(null), "privatelink_friends_anonymous");
  assert.equal(getDeterministicPeerId("legacy-user"), "pl-legacy-user");
  assert.equal(getDeterministicPeerId(null), null);
});
test("routing records do not require an unverified fingerprint", () => {
  assert.equal(isValidFriendRecord({ id:"pl-user1" }),true);
  assert.equal(isValidFriendRecord({id:"bad ID with spaces!"}),false);
  assert.equal(isValidFriendRecord({id:""}),false);
  assert.equal(isValidFriendRecord({id:"pl-user1",displayName:42}),false);
});
test("local contact CRUD preserves aliases while stripping legacy metadata", () => {
  memory.clear();
  const user = "alice", other = "bob";
  assert.deepEqual(saveFriend(user, {id:"pl-bob",displayName:"Bob",email:"bob@example.com",fingerprint:"old",userId:"account-id",addedAt:123}),{id:"pl-bob",displayName:"Bob"});
  saveFriend(user,{id:"pl-charlie",displayName:"Charlie"});
  assert.deepEqual(getFriends(user).map(f=>f.id),["pl-charlie","pl-bob"]);
  assert.deepEqual(getFriends(other),[]);
  assert.equal(findFriendByPeerId(user,"pl-bob").displayName,"Bob");
  assert.equal(saveFriend(user,{id:"pl-bob"}).displayName,"Bob");
  assert.deepEqual(removeFriend(user,"pl-charlie"),[{id:"pl-bob",displayName:"Bob"}]);
  assert.ok(!memory.get(getFriendsStorageKey(user)).includes("@"));
});
test("legacy local contact storage is minimized when read", () => {
  memory.clear();
  memory.set(getFriendsStorageKey("alice"), JSON.stringify([{id:"pl-bob",displayName:"Bob",email:"private@example.com",uid:"private",fingerprint:"legacy",ts:1}]));
  assert.deepEqual(getFriends("alice"),[{id:"pl-bob",displayName:"Bob"}]);
  assert.deepEqual(JSON.parse(memory.get(getFriendsStorageKey("alice"))),[{id:"pl-bob",displayName:"Bob"}]);
});
test("new invite contains only the actual routing ID and version", () => {
  const id="pl-temporary-routing-id";
  const invite = generateInvitePayload(id,"https://privatelink.network");
  assert.deepEqual(invite.payload,{v:2,id});
  assert.deepEqual(JSON.parse(atob(invite.token.replaceAll("-","+").replaceAll("_","/"))),{v:2,id});
  assert.deepEqual(parseInvitePayload(invite.token),{id});
  assert.deepEqual(parseInvitePayload(invite.url),{id});
});
test("legacy invite is accepted only as a route and never copies private fields", () => {
  const legacy=btoa(JSON.stringify({v:1,id:"pl-old",uid:"account",email:"private@example.com",name:"Person",fp:"old",ts:123}));
  assert.deepEqual(parseInvitePayload(legacy),{id:"pl-old"});
  assert.equal(parseInvitePayload(btoa(JSON.stringify({v:2,id:"pl-new",email:"not-allowed@example.com"}))),null);
  assert.equal(parseInvitePayload("https://privatelink.network#invite=bad_data!"),null);
  assert.equal(parseInvitePayload("A".repeat(3000)),null);
  assert.equal(parseInvitePayload(""),null);
  assert.equal(parseInvitePayload(null),null);
});
