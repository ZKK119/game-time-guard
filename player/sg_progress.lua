-- 学习守护 · mpv 进度快照
-- 每 0.5 秒把 time-pos / duration / speed / pause 写进 JSON 文件，
-- 由 Python 侧读取。避免 Windows 命名管道的阻塞问题。
local out_path = mp.get_opt("sg-progress-file")
local function log(msg) mp.log("info", "studyguard: " .. tostring(msg)) end

if not out_path or out_path == "" then
    log("缺少 --script-opts=sg-progress-file=...")
    return
end

local fh = io.open(out_path, "w")
if not fh then
    log("无法写入 " .. out_path)
    return
end

local function num(name, default)
    local v = mp.get_property_number(name)
    if v == nil then return default end
    return v
end

local function bool(name, default)
    local v = mp.get_property_native(name)
    if v == nil then return default end
    return v and true or false
end

local function tick()
    local payload = string.format(
        '{"pos":%.3f,"dur":%.3f,"speed":%.3f,"pause":%s,"eof":%s,"loaded":%s}',
        num("time-pos", -1), num("duration", -1), num("speed", 1),
        tostring(bool("pause", false)), tostring(bool("eof-reached", false)),
        tostring(num("duration", -1) > 0)
    )
    -- 固定宽度写入，避开“上次内容更短”时残留旧字节
    local padded = payload .. string.rep(" ", math.max(0, 200 - #payload)) .. "\n"
    fh:seek("set")
    fh:write(padded)
    fh:flush()
end

mp.add_periodic_timer(0.5, tick)
mp.register_event("file-loaded", tick)
mp.register_event("end-file", tick)
tick()
log("started -> " .. out_path)
