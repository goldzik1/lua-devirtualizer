'use strict';
// A small protected script whose program does not exist before its host has been asked for the key.

const KEY = 7; // length of the class name "Players"
const ASK_ENGINE = '#game:GetService("Players").ClassName';
const TEXT = `LPH~${'z'.repeat(40)}`; // stands for the encoded program, by which a loader is recognised

/**
 * A tiny VM. Its first program calls decode(), which subtracts a key from the numbers of the second one, and starts what it gets. Like a
 * real deserializer, decode() fails when the key was wrong. `key` is the expression the key is computed with.
 * Without prologue the loader itself decodes the script, and no instruction gets hold of the VM's own functions.
 * `setup`: statements that decode() runs first. `locals`: statements in front of the VM. `call`: how the VM calls a function of the script.
 * @param {Array} script instructions [op, a, b, c]: 1 r[a] = T, 2 r[a] = r[b][strings[c]], 3 r[a] = r[a](r[b]), 4 r[a] = strings[b], 5 return r[a](...),
 *   6 r[a] = getfenv()[strings[b]], 7 end, 8 the same instruction again, for ever
 */
function twoStages(script, strings, { prologue: hasPrologue = true, setup = '', key = hasPrologue ? ASK_ENGINE : '#Instance.new("TextBox").ClassName',
  locals = '', call = 'R[A[pc]](R[B[pc]])' } = {}) {
  const columns = script.map(([op, a, b, c]) => `{${[op, a, b, c].map(n => n + KEY).join(',')}}`).join(',');
  const prologue = [[1, 1], [2, 2, 1, 1], [1, 3], [3, 2, 3], [5, 2]]; // r1 = T; r2 = T.decode; r3 = T; r2 = r2(r3); return r2(...)
  const column = i => prologue.map(x => x[i] || 0).join(',');
  return `${locals}
  return setmetatable({
    text = "${TEXT}",
    names = { "decode" },
    strings = { ${strings.map(s => JSON.stringify(s)).join(',')} },
    code = { ${columns} },
    make = function(T, OPS, A, B, C, K)
      return function(...)
        local pc, R = 1, {}
        while true do
          local op = OPS[pc]
          if op < 4 then
            if op == 1 then R[A[pc]] = ${hasPrologue ? 'T' : 'nil'}
            elseif op == 2 then R[A[pc]] = R[B[pc]][K[C[pc]]]
            else R[A[pc]] = ${call} end
          elseif op == 4 then R[A[pc]] = K[B[pc]]
          elseif op == 5 then return R[A[pc]](...)
          elseif op == 6 then R[A[pc]] = getfenv()[K[B[pc]]]
          elseif op == 8 then pc = pc - 1
          else return end
          pc = pc + 1
        end
      end
    end,
    key = function() return ${key} end,
    decode = function(T)
      ${setup}
      local key, columns = T.key(), { {}, {}, {}, {} }
      for i, row in ipairs(T.code) do for j = 1, 4 do columns[j][i] = row[j] - key end end
      if columns[1][#T.code] ~= 7 then error("damaged code") end
      return T.make(T, columns[1], columns[2], columns[3], columns[4], T.strings)
    end,
    start = function(T) ${hasPrologue ? '' : 'do return T.decode(T) end '}return T.make(T, {${column(0)}}, {${column(1)}}, {${column(2)}}, {${column(3)}}, T.names) end,
  }, {}):start()(...)`;
}

module.exports = { twoStages };
