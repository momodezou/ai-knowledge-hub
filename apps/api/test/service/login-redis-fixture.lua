KEYS = { "account", "source", "stage" }
ARGV = { "5", "30", "900000", "epoch" }

local keys, writes = {}, {}
local denied, faults = {}, {}

local function allowed(command, key)
  return not denied[command .. ":" .. key]
end

local handlers = {
  GET = function(key)
    return keys[key] and keys[key].value or false
  end,
  HGET = function(key, field)
    return keys[key] and keys[key].hash[field] or false
  end,
  PTTL = function(key)
    return keys[key] and (keys[key].ttl or -1) or -2
  end,
  EXISTS = function(key)
    return keys[key] and 1 or 0
  end,
  INCR = function(key)
    keys[key] = keys[key] or { value = "0" }
    local value = tonumber(keys[key].value) + 1
    keys[key].value = tostring(value)
    return value
  end,
  HSET = function(key, field1, value1, field2, value2)
    assert(not keys[key])
    keys[key] = { hash = { [field1] = value1, [field2] = tostring(value2) } }
    return 2
  end,
  HINCRBY = function(key, field, delta)
    local value = tonumber(keys[key].hash[field] or "0") + delta
    keys[key].hash[field] = tostring(value)
    return value
  end,
  PEXPIRE = function(key, milliseconds)
    if not keys[key] then return 0 end
    keys[key].ttl = milliseconds
    return 1
  end,
  EXPIRE = function(key, seconds)
    if not keys[key] then return 0 end
    keys[key].ttl = seconds * 1000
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

local read = { GET = true, HGET = true, PTTL = true, EXISTS = true }
redis = {
  acl_check_cmd = allowed,
  call = function(command, key, ...)
    assert(allowed(command, key), "ACL denial")
    if not read[command] then writes[#writes + 1] = command .. ":" .. key end
    local fault = faults[command .. ":" .. key]
    if fault then
      local result = fault()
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
