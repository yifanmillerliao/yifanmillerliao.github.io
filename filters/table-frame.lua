--[[
A table without a caption scrolls inside its own frame on a narrow screen, as
a captioned one does. Quarto gives a captioned table a frame of its own
(figure.quarto-float-tbl > div[aria-describedby]) and leaves one without a
caption bare, so a bare table wider than its column pushed the whole page
sideways. This wraps each bare table in a div.table-frame, which
styles/components/article-tables.scss gives the same frame as the captioned
tables', and assets/html/table-scroll.html the same edge shadows.

It runs before Quarto reads the document (at: pre-ast), while a captioned
table still carries its caption: a table with a caption, or inside a table
float's div (::: {#tbl-…}), is Quarto's to frame and is left alone. A table
that fits its column sits exactly where it sat before: the frame takes the
table's margins.
]]

local function bare(tbl)
  return #tbl.caption.long == 0 and tbl.identifier == ""
end

return {
  {
    traverse = "topdown",
    Div = function(div)
      if div.identifier:match("^tbl%-") then return nil, false end
    end,
    Table = function(tbl)
      if not bare(tbl) then return nil, false end
      return pandoc.Div({ tbl }, pandoc.Attr("", { "table-frame" })), false
    end,
  },
}
