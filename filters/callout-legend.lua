--[[
The legend for the x̄ mark. On a page with at least one collapsible box
(a callout with collapse="true"), a static bar goes after the title block, in
the look of a shut box, saying what the mark means. Its words are
`callout-legend` in _quarto.yml, the one place they are kept; its look is in
styles/components/callouts.scss.

Runs before Quarto turns callouts into its own nodes (at: pre-ast in
_quarto.yml), while they are still plain divs, so no article's source has to
carry anything for it.
]]

local function is_collapsible_callout(div)
  if div.attributes["collapse"] ~= "true" then return false end
  for _, class in ipairs(div.classes) do
    if class:match("^callout") then return true end
  end
  return false
end

local function has_collapsible(blocks)
  local found = false
  blocks:walk({
    Div = function(div)
      if is_collapsible_callout(div) then found = true end
    end,
  })
  return found
end

local function escape_html(text)
  return (text:gsub("&", "&amp;"):gsub("<", "&lt;"):gsub(">", "&gt;"))
end

function Pandoc(doc)
  if not quarto.doc.is_format("html") then return nil end
  local words = doc.meta["callout-legend"]
  if words == nil or not has_collapsible(doc.blocks) then return nil end
  -- The x̄ in the words gets its own face (callouts.scss): the label face
  -- cannot put the bar over its x.
  local text = escape_html(pandoc.utils.stringify(words))
    :gsub("x\u{304}", '<span class="callout-legend__symbol">%0</span>')
  local html = '<div class="callout-legend" role="note">'
    .. '<span class="callout-legend__mark" role="img" aria-label="x-bar symbol"></span>'
    .. '<p class="callout-legend__text">' .. text .. "</p>"
    .. "</div>"
  table.insert(doc.blocks, 1, pandoc.RawBlock("html", html))
  return doc
end
