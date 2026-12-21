--[[
Chinese in the text: each run of CJK characters is wrapped in
<span lang="zh-Hans">, so the browser sets it in the Chinese face (the stack
is $font-family-cjk in styles/tokens.scss) and reads it as Chinese, while the
pages' sources stay plain text. A run is ideographs and the punctuation and
full-width forms that belong with them; the curly quotes and Latin punctuation
around a run are not CJK characters and stay outside it, in the text's face.
A word with Chinese in it (the text between two spaces, quotes and punctuation
included, as “一帆”风顺,) is wrapped once more, in <span class="zh-word">, so
it wraps as an English word does, whole, and not between any two characters
as Chinese text may (styles/base.scss).

The face is a subset of exactly the characters the built site uses
(tools/cjk_subset.py); tools/check fails when a page uses one it lacks. Both
use the same ranges as this file.
]]

local function is_cjk(c)
  return (c >= 0x2E80 and c <= 0x2FDF)      -- radicals
      or (c >= 0x3000 and c <= 0x303F)      -- CJK symbols and punctuation
      or (c >= 0x3040 and c <= 0x30FF)      -- kana
      or (c >= 0x3100 and c <= 0x312F)      -- bopomofo
      or (c >= 0x3190 and c <= 0x31FF)
      or (c >= 0x3400 and c <= 0x4DBF)      -- extension A
      or (c >= 0x4E00 and c <= 0x9FFF)      -- unified ideographs
      or (c >= 0xF900 and c <= 0xFAFF)      -- compatibility ideographs
      or (c >= 0xFE30 and c <= 0xFE4F)      -- compatibility forms
      or (c >= 0xFF00 and c <= 0xFFEF)      -- full-width forms
      or (c >= 0x20000 and c <= 0x3FFFF)    -- extensions B and on
end

local function zh(text)
  return pandoc.Span({ pandoc.Str(text) }, pandoc.Attr("", {}, { { "lang", "zh-Hans" } }))
end

function Str(el)
  local s = el.text
  if not s:find("[\226-\244]") then return nil end   -- nothing from U+2000 up: no CJK
  local out, run, cjk = {}, {}, nil
  local function flush()
    if #run == 0 then return end
    local text = table.concat(run)
    table.insert(out, cjk and zh(text) or pandoc.Str(text))
    run = {}
  end
  for _, c in utf8.codes(s) do
    local this = is_cjk(c)
    if this ~= cjk then flush(); cjk = this end
    table.insert(run, utf8.char(c))
  end
  flush()
  if #out == 1 and out[1].t == "Str" then return nil end
  return pandoc.Span(out, pandoc.Attr("", { "zh-word" }))
end

-- A page's description for search (description-meta) is a tag's value in the
-- head, never shown: Str above has run on the metadata too, so it is made
-- plain text again, or its spans would be written into the tag.
function Meta(m)
  if m["description-meta"] == nil then return nil end
  m["description-meta"] = pandoc.utils.stringify(m["description-meta"])
  return m
end
