-- How long does the water of a rain barrel last? Reads a diary with one day per line. Written for this test.
local CAPACITY = 300
local PLANTS = { tomato = 1.5, bean = 0.8, pumpkin = 3 }

local function readDiary(path)
  local file, err = io.open(path, "r")
  if not file then error("cannot open " .. path .. ": " .. err) end
  local days = {}
  for line in file:lines() do
    local date, rain, temperature = line:match("^(%S+)%s+(%d+)%s+(%-?%d+)$")
    if date then
      table.insert(days, { date = date, rain = tonumber(rain), temperature = tonumber(temperature) })
    end
  end
  file:close()
  return days
end

local function waterNeeded(garden, temperature)
  local total = 0
  for name, count in pairs(garden) do
    local litres = PLANTS[name] or 1
    total = total + litres * count
  end
  if temperature > 28 then total = total * 1.5 end
  return total
end

local function simulate(days, garden)
  local level, dryDays = CAPACITY, 0
  for index, day in ipairs(days) do
    level = math.min(CAPACITY, level + day.rain * 2)
    local needed = waterNeeded(garden, day.temperature)
    if needed > level then
      dryDays = dryDays + 1
      print(string.format("day %d (%s): %d litres are missing", index, day.date, needed - level))
      level = 0
    else
      level = level - needed
    end
  end
  return level, dryDays
end

local function average(values)
  local sum = 0
  for i = 1, #values do sum = sum + values[i] end
  return #values > 0 and sum / #values or 0
end

local days = readDiary(arg[1] or "diary.txt")
local temperatures = {}
for i, day in ipairs(days) do temperatures[i] = day.temperature end

local level, dryDays = simulate(days, { tomato = 12, bean = 30, pumpkin = 4 })
print(("%d days, %.1f degrees on average"):format(#days, average(temperatures)))
print(("%d litres are left, %d days were too dry"):format(level, dryDays))
