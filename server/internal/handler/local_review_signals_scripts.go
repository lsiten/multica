package handler

import "github.com/redis/go-redis/v9"

// Queue and command keys for one workspace/runtime share a Redis Cluster hash slot.
var enqueueWorkspaceSignal = redis.NewScript(`
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('LLEN', KEYS[1]) >= tonumber(ARGV[5]) then return 0 end
redis.call('HSET', KEYS[2], 'token', ARGV[2], 'payload', ARGV[3], 'state', 'queued', 'metadata_kind', ARGV[6], 'file_read', ARGV[7])
local ttl = tonumber(ARGV[4])
if ARGV[6] == 'file_operation' then
  redis.call('HSET', KEYS[2], 'claim_grace_ms', ARGV[8])
  ttl = ttl + tonumber(ARGV[8])
end
redis.call('PEXPIRE', KEYS[2], ttl)
redis.call('RPUSH', KEYS[1], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
`)

var nextWorkspaceSignal = redis.NewScript(`
for _, queue in ipairs(KEYS) do
  local id = redis.call('LINDEX', queue, 0)
  if id then return {queue, id} end
end
return nil
`)

var claimWorkspaceSignal = redis.NewScript(`
if redis.call('LINDEX', KEYS[1], 0) ~= ARGV[1] then return nil end
local payload = redis.call('HGET', KEYS[2], 'payload')
local file_operation = redis.call('HGET', KEYS[2], 'metadata_kind') == 'file_operation'
local claim_grace = tonumber(redis.call('HGET', KEYS[2], 'claim_grace_ms') or '0')
if claim_grace > 0 and redis.call('PTTL', KEYS[2]) <= claim_grace then
  redis.call('LPOP', KEYS[1])
  return nil
end
if payload and ARGV[2] == '1' and redis.call('HGET', KEYS[2], 'file_read') ~= '1' then return {} end
redis.call('LPOP', KEYS[1])
if not payload then return nil end
redis.call('HSET', KEYS[2], 'state', 'claimed')
redis.call('HDEL', KEYS[2], 'payload', 'claim_grace_ms')
if file_operation then
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
local more = '0'
if redis.call('LLEN', KEYS[1]) > 0 then more = '1' end
for i = 3, #KEYS do
  if more == '1' then break end
  if KEYS[i] ~= KEYS[1] and redis.call('LLEN', KEYS[i]) > 0 then more = '1' end
end
return {payload, more}
`)

var activeWorkspaceSignal = redis.NewScript(`
if redis.call('HGET', KEYS[1], 'state') == 'claimed' and redis.call('HGET', KEYS[1], 'token') == ARGV[1] then return 1 end
return 0
`)

var workspaceSignalMetadataKind = redis.NewScript(`
if redis.call('HGET', KEYS[1], 'state') ~= 'claimed' or redis.call('HGET', KEYS[1], 'token') ~= ARGV[1] then return nil end
return redis.call('HGET', KEYS[1], 'metadata_kind')
`)

var completeWorkspaceSignal = redis.NewScript(`
if redis.call('HGET', KEYS[1], 'token') ~= ARGV[1] then return 0 end
local state = redis.call('HGET', KEYS[1], 'state')
if state == 'complete' then return 1 end
if state ~= 'claimed' then return 0 end
redis.call('HSET', KEYS[1], 'state', 'complete', 'result', ARGV[2])
if redis.call('HGET', KEYS[1], 'metadata_kind') == 'file_operation' then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
end
redis.call('PUBLISH', KEYS[1], 'complete')
return 1
`)

var removeWorkspaceSignal = redis.NewScript(`
local token = redis.call('HGET', KEYS[2], 'token')
if token and token ~= ARGV[2] then return 0 end
local state = redis.call('HGET', KEYS[2], 'state')
local file_operation = redis.call('HGET', KEYS[2], 'metadata_kind') == 'file_operation'
if state == 'claimed' and file_operation then return 0 end
local unclaimed = token == ARGV[2] and state == 'queued' and file_operation
redis.call('LREM', KEYS[1], 1, ARGV[1])
redis.call('DEL', KEYS[2])
if unclaimed then return 1 end
return 0
`)
