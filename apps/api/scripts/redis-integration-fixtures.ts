import { check } from './development-db.js';

const ownershipTtlMs = 1_800_000;
const failureTtlSeconds = 900;

export const registerRun = `
local owner = KEYS[#KEYS]
local function allowed(...)
  return redis.acl_check_cmd(...)
end
if not allowed("GET", owner) or not allowed("SET", owner, ARGV[1], "PX", ARGV[2], "NX")
  or not allowed("EXISTS", owner) or not allowed("DEL", owner) then
  return redis.error_reply("Fixture ownership command unavailable")
end
for i = 1, #KEYS - 1 do
  local key = KEYS[i]
  if not (allowed("EXISTS", key) and allowed("DEL", key) and allowed("GET", key)
    and allowed("INCR", key) and allowed("PEXPIRE", key, 1) and allowed("EXPIRE", key, 1)
    and allowed("PTTL", key) and allowed("HGET", key, "epoch")
    and allowed("HSET", key, "epoch", ARGV[1]) and allowed("HINCRBY", key, "attempts", 1)) then
    return redis.error_reply("Fixture counter command unavailable")
  end
end
if redis.call("EXISTS", unpack(KEYS)) ~= 0 then
  return redis.error_reply("Fixture key already exists")
end
return redis.call("SET", owner, ARGV[1], "PX", ARGV[2], "NX")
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
if not ok then
  for i = 1, #KEYS - 1 do
    local key = KEYS[i]
    if redis.call("PTTL", key) == -1 then
      if redis.pcall("EXPIRE", key, ${failureTtlSeconds}) ~= 1 then
        redis.call("DEL", key)
      end
    end
  end
  return redis.error_reply("Fixture mutation failed")
end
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
  check(prefix && keys.length > 0 && registered.size === keys.length &&
    !registered.has(owner) && keys.every(key => key.startsWith(prefix)), 'Invalid fixture key list');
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
