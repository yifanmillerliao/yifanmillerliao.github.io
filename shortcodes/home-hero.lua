-- The home page's hero, as {{< home-hero >}}. Its words live in index.qmd's
-- front matter, under `hero:`; this file is its markup, in one place. The
-- words may use Markdown (emphasis, links); typographic quotes and dashes
-- come out as they do anywhere else on the site.
--
-- Two things in the markup are deliberate:
--   - The kicker comes before the name in source order. When an h1 is the
--     first block of a document, Quarto lifts it out into its own title block
--     above the hero; CSS puts the name back on top visually.
--   - The credit's one-line form, used where the hero sits side by side, is
--     one unbroken run of text (split into pieces it measures a 64th of a
--     pixel wider and shifts). The two-line form, used on the postcard below
--     861px, is a second copy; only one of the two is ever displayed.

-- A front-matter value as inline HTML.
local function html(value)
  if value == nil then return "" end
  local kind, inlines = pandoc.utils.type(value), nil
  if kind == "Inlines" then
    inlines = value
  elseif kind == "Blocks" then
    inlines = pandoc.utils.blocks_to_inlines(value)
  else
    inlines = pandoc.Inlines({ pandoc.Str(pandoc.utils.stringify(value)) })
  end
  local out = pandoc.write(pandoc.Pandoc({ pandoc.Plain(inlines) }), "html", { wrap_text = "none" })
  return (out:gsub("%s+$", ""))
end

-- A front-matter value as an attribute's text.
local function attr(value)
  local s = pandoc.utils.stringify(value or "")
  return (s:gsub("&", "&amp;"):gsub('"', "&quot;"):gsub("<", "&lt;"):gsub(">", "&gt;"))
end

-- Two halves of a line, "a · b": side by side where they fit, one under the
-- other on a narrow screen, where the dot goes (styles/pages/home-page.scss).
local function halves(list)
  if #list < 2 then return html(list[1]) end
  return '<span class="split__half">' .. html(list[1]) .. '</span>' ..
         '<span class="split__dot"> · </span>' ..
         '<span class="split__half">' .. html(list[2]) .. '</span>'
end

local function credit(list)
  if #list < 2 then return html(list[1]) end
  return '<span class="split__one">' .. html(list[1]) .. ' · ' .. html(list[2]) .. '</span>' ..
         '<span class="split__two"><span class="split__half">' .. html(list[1]) .. '</span>' ..
         '<span class="split__half">' .. html(list[2]) .. '</span></span>'
end

-- The photograph the screen will draw, fetched ahead of the stylesheet that
-- names it: the 1000px copy below 600px, the 2400px one from 600 (the split in
-- styles/pages/home-page.scss, $bp-phone; the media below are what its
-- below() and from() write). WebP only: a browser without it skips these and
-- takes the JPEG from the stylesheet. The address is the copy the stylesheet
-- loads: Quarto puts a stylesheet's images beside it, under
-- site_libs/bootstrap/ (Quarto 1.9.38); any other would fetch it twice.
local PRELOAD = table.concat({
  '<link rel="preload" as="image" href="site_libs/bootstrap/assets/img/hero-forest-mobile.webp" type="image/webp" media="(max-width: 599.98px)">',
  '<link rel="preload" as="image" href="site_libs/bootstrap/assets/img/hero-forest.webp" type="image/webp" media="(min-width: 600px)">',
}, "\n")

return {
  ["home-hero"] = function(args, kwargs, meta)
    quarto.doc.include_text("in-header", PRELOAD)
    local h = meta.hero or {}
    local out = { '<header class="home-hero">', '  <div class="home-hero__copy">' }
    local function add(line) out[#out + 1] = line end
    add('    <p class="home-hero__kicker">' .. halves(h.kicker or {}) .. '</p>')
    add('    <h1 class="home-hero__name">' .. html(h.name) .. '</h1>')
    add('')
    add('    <p class="home-hero__greeting">' .. html(h.greeting) .. '</p>')
    for _, p in ipairs(h.paragraphs or {}) do
      add('    <p class="home-hero__lede">' .. html(p) .. '</p>')
    end
    add('')
    -- The doors: one pill of plain links, heavy to light, each with its label
    -- and the shorter one it takes where they share a narrow column.
    add('    <p class="home-hero__doors">')
    for i, a in ipairs(h.actions or {}) do
      add('      <a class="door door--' .. i .. '" href="' .. attr(a.link) .. '">' ..
          '<span class="door__long">' .. html(a.text) .. '</span>' ..
          '<span class="door__short">' .. html(a.short or a.text) .. '</span></a>')
    end
    add('    </p>')
    add('  </div>')
    add('')
    add('  <div class="home-hero__photo" role="img"')
    add('       aria-label="' .. attr(h.photo) .. '"></div>')
    add('  <p class="home-hero__credit">' .. credit(h.credit or {}) .. '</p>')
    add('</header>')
    return pandoc.RawBlock("html", table.concat(out, "\n"))
  end
}
