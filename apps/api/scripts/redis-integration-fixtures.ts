import { check } from './development-db.js';

const ownershipTtlMs = 1_800_000;
const failureTtlSeconds = 900;
const fixtureOwnerPattern = /^akh:\{redis-(?:test|fault)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}:owned$/;

export const registerRun = `
local owner = KEYS[#KEYS]
local allowed = redis.acl_check_cmd
if allowed ~= nil then
  if type(allowed) ~= "function" or allowed("GET", owner) ~= true
    or allowed("SET", owner, ARGV[1], "PX", ARGV[2], "NX") ~= true
    or allowed("PTTL", owner) ~= true
    or allowed("EXISTS", unpack(KEYS)) ~= true or allowed("DEL", unpack(KEYS)) ~= true then
    return redis.error_reply("Fixture ownership command unavailable")
  end
  for i = 1, #KEYS - 1 do
    local key = KEYS[i]
    if allowed("PTTL", key) ~= true or allowed("EXPIRE", key, 1) ~= true then
      return redis.error_reply("Fixture cleanup command unavailable")
    end
  end
end
if redis.call("EXISTS", unpack(KEYS)) ~= 0 then
  return redis.error_reply("Fixture key already exists")
end
local registered = redis.call("SET", owner, ARGV[1], "PX", ARGV[2], "NX")
if type(registered) ~= "table" or registered.ok ~= "OK" then
  return redis.error_reply("Fixture registration rejected")
end
local ttl = redis.call("PTTL", owner)
if type(ttl) ~= "number" or ttl <= 0 or ttl > tonumber(ARGV[2]) then
  return redis.error_reply("Fixture ownership expiry could not be verified")
end
return registered
`;

export function guardFixtureWrite(script: string): string {
  return `
if redis.call("GET", KEYS[#KEYS]) ~= ARGV[#ARGV] then
  return redis.error_reply("Fixture ownership not confirmed")
end
local function execute()
${script}
end
local ok, result = pcall(execute)
local validExpiry = true
for i = 1, #KEYS - 1 do
  local key = KEYS[i]
  local ttl = redis.pcall("PTTL", key)
  if ttl == -1 then
    validExpiry = false
    redis.pcall("EXPIRE", key, ${failureTtlSeconds})
    ttl = redis.pcall("PTTL", key)
    if ttl ~= -2 and (type(ttl) ~= "number" or ttl < 0 or ttl > ${failureTtlSeconds} * 1000) then
      redis.pcall("DEL", key)
    end
  elseif ttl ~= -2 and (type(ttl) ~= "number" or ttl < 0 or ttl > ${failureTtlSeconds} * 1000) then
    validExpiry = false
  end
end
if not validExpiry then return redis.error_reply("Fixture counter expiry failed verification") end
if not ok then return redis.error_reply("Fixture mutation failed") end
return result
`;
}

export const cleanupRun = `
if redis.call("GET", KEYS[#KEYS]) ~= ARGV[1] then
  return 0
end
redis.call("DEL", unpack(KEYS))
return 1
`;

interface FixtureClient {
  eval(lua: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
  exists(...keys: string[]): Promise<number>;
}

export class RedisFixtureCleanupError extends Error {
  constructor(readonly remaining: number | undefined) {
    super(remaining === undefined
      ? 'Redis fixture cleanup failed; residual key count could not be verified.'
      : `Redis fixture cleanup failed; ${remaining} exact fixture keys remain.`);
  }
}

export async function withRedisFixture<T>(
  client: FixtureClient, owner: string, keys: readonly string[], token: string,
  verify: (mutate: (lua: string, keys: string[], args: string[]) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  const registered = new Set(keys);
  const prefix = owner.slice(0, owner.lastIndexOf(':') + 1);
  check(fixtureOwnerPattern.test(owner) && keys.length > 0 && registered.size === keys.length &&
    !registered.has(owner) && keys.every(key => key.startsWith(prefix) && key.length > prefix.length),
  'Invalid fixture key list');
  const allKeys = [...keys, owner];
  // This immutable value records the exact candidates before the first counter mutation.
  const manifest = JSON.stringify({ token, keys });
  try {
    const result = await client.eval(registerRun, allKeys.length, ...allKeys, manifest, String(ownershipTtlMs));
    check(result === 'OK', 'Redis fixture registration failed');
    return await verify((script, mutationKeys, args) => {
      check(mutationKeys.every(key => registered.has(key)), 'Fixture mutation tried to use an unregistered key');
      return client.eval(guardFixtureWrite(script), mutationKeys.length + 1, ...mutationKeys, owner, ...args, manifest);
    });
  } finally {
    // The response to registration can be lost after the server ran it.
    await client.eval(cleanupRun, allKeys.length, ...allKeys, manifest).catch(() => {});
    const remaining = await client.exists(...allKeys).catch(() => undefined);
    if (remaining !== 0) {
      throw new RedisFixtureCleanupError(remaining);
    }
  }
}
