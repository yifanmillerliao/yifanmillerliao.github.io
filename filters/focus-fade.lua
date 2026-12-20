--[[
A paragraph that goes out of focus from a phrase to its end. In the source, a
div with the class and the phrase it starts at:

  ::: {.focus-fade from="and interdisciplinary"}
  The paragraph.
  :::

From the first word of the phrase to the paragraph's end, each word becomes
its own span, a little more blurred and faded than the one before, on a square
curve: for word k of n (k = 0 … n − 1), f = (k / (n − 1))², blur
0.8 + 2.8·f px, and opacity 1 − range·f, the range the stylesheet's per scheme
($focus-fade-range in styles/tokens.scss: .185 in light, so every word keeps
4.5:1, and .32 in dark). This writes each word's blur and f, computed at every
render, so the words can change without touching this file. The spaces between the words
stay ordinary spaces, so the lines wrap as they would without the effect, and
the words stay text for copying, search and screen readers. The look (and no
blur in print) is in styles/components/focus-fade.scss.
]]

local BLUR_FROM, BLUR_RANGE = 0.8, 2.8

local function num(x, places)
  local s = string.format("%." .. places .. "f", x):gsub("0+$", ""):gsub("%.$", "")
  return s
end

local function is_gap(el) return el.t == "Space" or el.t == "SoftBreak" or el.t == "LineBreak" end

-- The paragraph's inlines as words (runs of inlines between spaces) and gaps.
local function words_of(inlines)
  local parts, word = {}, nil
  for _, el in ipairs(inlines) do
    if is_gap(el) then
      if word then table.insert(parts, { word = word }); word = nil end
      table.insert(parts, { gap = el })
    else
      word = word or {}
      table.insert(word, el)
    end
  end
  if word then table.insert(parts, { word = word }) end
  return parts
end

-- The index in `parts` of the word that starts the phrase, or nil.
local function find_phrase(parts, phrase)
  local want = {}
  for w in phrase:gmatch("%S+") do table.insert(want, (w:gsub("'", "’"))) end
  if #want == 0 then return nil end
  local seq = {}
  for i, p in ipairs(parts) do
    if p.word then table.insert(seq, { i = i, text = pandoc.utils.stringify(p.word) }) end
  end
  for s = 1, #seq - #want + 1 do
    local ok = true
    for j = 1, #want do
      if seq[s + j - 1].text ~= want[j] then ok = false; break end
    end
    if ok then return seq[s].i end
  end
  return nil
end

local function fade(para, phrase)
  local parts = words_of(para.content)
  local start = find_phrase(parts, phrase)
  if not start then return false end
  local n = 0
  for i = start, #parts do if parts[i].word then n = n + 1 end end
  local out, k = pandoc.Inlines({}), 0
  for i, p in ipairs(parts) do
    if p.gap then
      out:insert(p.gap)
    elseif i < start then
      out:extend(p.word)
    else
      local f = n > 1 and (k / (n - 1)) ^ 2 or 0
      local style = "--blur: " .. num(BLUR_FROM + BLUR_RANGE * f, 2) .. "px; --f: " .. num(f, 4)
      out:insert(pandoc.Span(p.word, pandoc.Attr("", { "focus-fade__word" }, { { "style", style } })))
      k = k + 1
    end
  end
  para.content = out
  return true
end

function Div(div)
  if not div.classes:includes("focus-fade") then return nil end
  local phrase = div.attributes["from"]
  div.attributes["from"] = nil
  if not phrase or not quarto.doc.is_format("html") then return div end
  local done = false
  div.content = div.content:walk({
    Para = function(para)
      if done then return nil end
      if fade(para, phrase) then done = true; return para end
    end,
  })
  if not done then
    io.stderr:write('focus-fade: "' .. phrase .. '" is not in the paragraph; it is left as it is\n')
  end
  return div
end
