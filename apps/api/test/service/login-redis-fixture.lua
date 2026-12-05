KEYS = { "account", "source", "stage" }
ARGV = { "5", "30", "900000", "epoch" }

local keys, writes = {}, {}
local denied, faults = {}, {}

local function allowed(command, key, destination)
  return not denied[command .. ":" .. key]
    and (command ~= "RENAMENX" or not denied["RENAMENX-target:" .. destination])
end

local handlers = {
  GET = function(key)
    assert(not keys[key] or not keys[key].hash, "WRONGTYPE")
    return keys[key] and keys[key].value or false
  end,
  HGET = function(key, field)
    assert(not keys[key] or keys[key].hash, "WRONGTYPE")
    return keys[key] and keys[key].hash[field] or false
  end,
  TYPE = function(key)
    return { ok = keys[key] and (keys[key].hash and "hash" or "string") or "none" }
  end,
  PTTL = function(key)
    return keys[key] and (keys[key].ttl or -1) or -2
  end,
  EXISTS = function(key)
    return keys[key] and 1 or 0
  end,
  SET = function(key, value, option, ttl, condition)
    if option == "PX" then
      assert(condition == "NX" and ttl > 0)
      if keys[key] then return false end
      keys[key] = { value = value, ttl = ttl }
    else
      assert(option == "XX" and ttl == "KEEPTTL")
      if not keys[key] then return false end
      assert(keys[key].ttl, "counter update requires a TTL")
      keys[key] = { value = value, ttl = keys[key].ttl }
    end
    return { ok = "OK" }
  end,
  PEXPIRE = function(key, milliseconds)
    if not keys[key] then return 0 end
    keys[key].ttl = milliseconds
    return 1
  end,
  RENAMENX = function(key, destination)
    if keys[destination] then return 0 end
    assert(keys[key])
    keys[destination], keys[key] = keys[key], nil
    return 1
  end,
  DEL = function(key)
    if not keys[key] then return 0 end
    keys[key] = nil
    return 1
  end
}

local read = { GET = true, HGET = true, TYPE = true, PTTL = true, EXISTS = true }
redis = {
  acl_check_cmd = allowed,
  call = function(command, key, ...)
    assert(allowed(command, key, ...), "NOPERM")
    if not read[command] then writes[#writes + 1] = command .. ":" .. key end
    local fault = faults[command .. ":" .. key]
    if fault then
      local result = fault(...)
      if result ~= nil then return result end
    end
    return handlers[command](key, ...)
  end,
  pcall = function(...)
    local ok, result = pcall(redis.call, ...)
    return ok and result or { err = result }
  end
}

local function commandFails() error("Simulated Redis command failure") end
