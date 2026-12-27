'use strict';
// The mock host for Roblox (lib/verify/roblox) and things that are not what the engine wants: arguments and values nobody checked, and parts of
// downloaded libraries, of which the host only knows how a script gets at them.
const { Suite } = require('./harness');
const { createHost } = require('../lib/verify/hosts');
const { readSource } = require('../lib/verify/source');

const suite = new Suite('roblox host');

/** Everything a script prints, and the error it ends with. */
function run(source) {
  const host = createHost('roblox', { hints: readSource(source, 'luau').hints });
  host.run(host.compile(source));
  host.drive(1);
  return host.events.filter(e => e.kind === 'print' || e.kind === 'error').map(e => e.args[0]).join('\n');
}
const expect = (label, source, wanted) => suite.test(label, () => {
  const got = run(source);
  suite.check(label, got === wanted, `expected ${JSON.stringify(wanted)}, got ${JSON.stringify(got)}`);
});

const LIBRARY = 'local library = loadstring(game:HttpGet("https://example.com/library"))()\n';
expect('parts of a library as properties the host computes with', `${LIBRARY}
  local frame, part = Instance.new("Frame", Instance.new("ScreenGui")), Instance.new("Part")
  frame.Size, frame.Rotation, part.Position = library.Size, library.Turn, library.Place
  print(frame.AbsoluteSize, frame.AbsoluteRotation, part.CFrame.Position)
  game:GetService("TweenService"):Create(frame, TweenInfo.new(1), library.Goals):Play()
  print(frame.AbsoluteSize, frame.Size == library.Size)`, '0, 0 0 0, 0, 0\n0, 0 true');
expect('an instance of unknown class takes any value', `
  local thing = workspace.Thing
  thing.Position = "here"
  print(thing:IsA("BasePart"), thing.CFrame.Rotation == CFrame.identity, thing.Position)`, 'true true here');
expect('parts of a library that pass for a type of the engine', `${LIBRARY}
  if typeof(library.frame) == "CFrame" and typeof(library.at) == "Vector3" and typeof(library.color) == "Color3" and typeof(library.data) == "buffer" then
    print(CFrame.new(1, 2, 3):Lerp(library.frame, 0), CFrame.lookAt(library.at, Vector3.zAxis).Position, Color3.toHSV(library.color) > 0)
    print(ColorSequenceKeypoint.new(0, library.color).Time, Ray.new(Vector3.zero, Vector3.xAxis):Distance(library.at))
    print(pcall(CFrame.identity.Lerp, library.at, library.frame, 0))
    print((pcall(buffer.len, library.data)))
  end`, `1, 2, 3, 1, 0, 0, 0, 1, 0, 0, 0, 1 0, 0, 0 true
0 0
false invalid argument #1 to 'Lerp' (CFrame expected, got Vector3)
false`);
expect('a part of a library that passes for an item of an enum', `${LIBRARY}
  if typeof(library.font) == "EnumItem" then print(typeof(Font.fromEnum(library.font))) end
  print(pcall(Font.fromEnum, library.other))`, 'Font\nfalse Unable to cast table to token');
expect('numbers without a meaning', `
  print(Color3.fromHSV(0 / 0, 1, 1), Random.new(0 / 0):NextInteger(2, 2), type(Random.new(1):NextInteger(0 / 0, 1 / 0)))
  for _, n in { 1e300, -1e300, 0 / 0 } do print(pcall(DateTime.fromUnixTimestamp, n), pcall(DateTime.fromUniversalTime, n)) end
  print(DateTime.fromIsoDate("+200000-01-01T00:00:00Z"), DateTime.fromUnixTimestamp(253402300799):ToIsoDate())`,
`0, 0, 0 2 number
false false the date is out of range
false false the date is out of range
false false the date is out of range
nil 9999-12-31T23:59:59Z`);
expect('texts of infinite numbers', `
  print(Vector2.new(1 / 0, 0 / 0), UDim.new(-1 / 0, 1), NumberRange.new(-1 / 0, 1 / 0), CFrame.new(1 / 0, 0, 0 / 0).Position)
  print(game.Players:GetNameFromUserIdAsync(1 / 0), (game.Players:GetUserThumbnailAsync(1e-7)))`,
`inf, nan -inf, 1 -inf inf  inf, 0, nan
User-9223372036854775808 rbxthumb://type=AvatarHeadShot&id=0`);
expect('control points a path does not have', `
  local path, point = Instance.new("Path2D"), Path2DControlPoint.new(UDim2.new())
  print(pcall(path.RemoveControlPoint, path, 1)) print(pcall(path.UpdateControlPoint, path, 1, point))
  path:SetControlPoints({ point })
  path:UpdateControlPoint(1, point) print(pcall(path.UpdateControlPoint, path, 1e9, point))
  path.Parent = Instance.new("ScreenGui") print(path:GetLength(), path:GetPositionOnCurve(0.5), path:GetTangentOnCurve(0 / 0))
  path:InsertControlPoint(2, Path2DControlPoint.new(UDim2.fromOffset(960, 0))) print(path:GetPositionOnCurve(0 / 0), path:GetTangentOnCurveArcLength(1))
  path:RemoveControlPoint(1) print(#path:GetControlPoints())`, `false Index out of range
false Index out of range
false Index out of range
0 {0, 0}, {0, 0} 0, 0
{0, 0}, {0, 0} 960, 0
1`);
expect('what a ray hits was destroyed', `
  local hit = workspace:Raycast(Vector3.zero, Vector3.yAxis)
  hit.Instance:Destroy()
  print(workspace:Raycast(Vector3.zero, Vector3.yAxis).Instance == hit.Instance)`, 'false');
expect('only a filter can be added to', `
  local params, search = RaycastParams.new(), CatalogSearchParams.new()
  params:AddToFilter({ workspace, game }) params:AddToFilter(workspace) print(#params.FilterDescendantsInstances)
  params.FilterDescendantsInstances = "workspace" print(pcall(params.AddToFilter, params, workspace))
  print(pcall(function() search:AddToFilter(workspace) end))`, `3
false invalid argument #1 to 'AddToFilter' (table expected, got string)
false AddToFilter is not a valid member of CatalogSearchParams`);
expect('drawings', `
  local line = Drawing.new("Line")
  line.Thickness = 3
  for k, v in pairs(line) do print(k, v) end
  print(pcall(line.Remove)) print(pcall(line.Destroy, {})) line:Remove() print(line.__OBJECT_EXISTS)`, `Thickness 3
false Expected ':' not '.' calling member function Remove
false Expected ':' not '.' calling member function Destroy
false`);
expect('functions of executors', `
  print(pcall(newcclosure)) print(pcall(setrawmetatable, {}, 5)) print(getmetatable(setrawmetatable(setmetatable({}, {}), nil)))
  writefile("a.lua", "return 7") getrawmetatable(getfenv()).__index.loadstring = nil print(loadstring, loadfile("a.lua")(), dofile("a.lua"))`,
`false missing argument #1 to 'newcclosure' (function expected)
false invalid argument #2 to 'setrawmetatable' (table expected, got number)
nil
nil 7 7`);

suite.finish();
