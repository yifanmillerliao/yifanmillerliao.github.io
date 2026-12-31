--[[
A table that Quarto leaves bare scrolls inside its own frame on a narrow
screen, as a numbered one does. Quarto gives a table with a label
(: caption {#tbl-…}, or inside ::: {#tbl-…}) a frame of its own
(figure.quarto-float-tbl > div[aria-describedby]) and leaves any other bare,
so a bare table wider than its column pushed the whole page sideways. This
wraps each in a div.table-frame, which styles/components/article-tables.scss
gives the same frame as the numbered tables', and
assets/html/table-scroll.html the same edge shadows.

A bare table with a caption (: caption, no label) would carry its caption
into the frame and scroll it out of sight with the table; the caption is
lifted out to stand above the frame (div.table-caption, styled as the
caption was), as a numbered table's does, and the table takes its name from
it (aria-labelledby). A table that fits its column sits exactly where it
sat before: the frame and the caption take the table's margins.

It runs before Quarto reads the document (at: pre-ast), while a table's label
is still in its caption.
]]

local captions = 0

local function labelled(tbl)
  if tbl.identifier:match("^tbl%-") then return true end
  return pandoc.utils.stringify(tbl.caption.long):match("{#tbl%-[^}]*}%s*$") ~= nil
end

return {
  {
    traverse = "topdown",
    Div = function(div)
      if div.identifier:match("^tbl%-") then return nil, false end
    end,
    Table = function(tbl)
      if labelled(tbl) then return nil, false end
      if #tbl.caption.long == 0 then
        return pandoc.Div({ tbl }, pandoc.Attr("", { "table-frame" })), false
      end
      captions = captions + 1
      local id = "table-caption-" .. captions
      local caption = pandoc.Div(tbl.caption.long, pandoc.Attr(id, { "table-caption" }))
      tbl.caption = pandoc.Caption()
      tbl.attr.attributes["aria-labelledby"] = id
      return { caption, pandoc.Div({ tbl }, pandoc.Attr("", { "table-frame" })) }, false
    end,
  },
}
