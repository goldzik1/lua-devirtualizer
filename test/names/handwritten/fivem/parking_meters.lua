-- Parking meters: a driver pays for minutes, a warden asks how long a car may stay. Written for this test.
local METER_COUNT = 12
local PRICE_PER_MINUTE = 3
local paidUntil = {}
local revenue = 0

local function normalise(plate)
  return string.upper(string.gsub(plate, "%s+", ""))
end

local function minutesLeft(plate)
  local deadline = paidUntil[plate]
  if not deadline then return 0 end
  local seconds = deadline - os.time()
  if seconds <= 0 then
    paidUntil[plate] = nil
    return 0
  end
  return math.ceil(seconds / 60)
end

local function saveRevenue()
  local contents = json.encode({ revenue = revenue, savedAt = os.time() })
  SaveResourceFile(GetCurrentResourceName(), "revenue.json", contents, -1)
end

RegisterNetEvent("meters:pay")
AddEventHandler("meters:pay", function(meterId, plate, minutes)
  local playerId = source
  if type(minutes) ~= "number" or minutes < 1 or minutes > 120 then return end
  if type(meterId) ~= "number" or meterId > METER_COUNT then return end
  plate = normalise(plate)
  local price = math.floor(minutes) * PRICE_PER_MINUTE
  local playerName = GetPlayerName(playerId)
  local start = math.max(paidUntil[plate] or 0, os.time())
  paidUntil[plate] = start + minutes * 60
  revenue = revenue + price
  TriggerClientEvent("meters:paid", playerId, meterId, price, minutesLeft(plate))
  print(("%s paid %d at meter %d"):format(playerName, price, meterId))
end)

RegisterCommand("meter", function(playerId, args)
  local plate = args[1]
  if not plate then
    TriggerClientEvent("chat:addMessage", playerId, { args = { "Meter", "Which car?" } })
    return
  end
  local minutes = minutesLeft(normalise(plate))
  local message = minutes > 0 and ("%d minutes left"):format(minutes) or "Not paid"
  TriggerClientEvent("chat:addMessage", playerId, { args = { "Meter", message } })
end, false)

CreateThread(function()
  while true do
    Wait(300000)
    local count = 0
    for plate in pairs(paidUntil) do
      if minutesLeft(plate) > 0 then count = count + 1 end
    end
    if count > 0 then saveRevenue() end
  end
end)
