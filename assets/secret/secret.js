/*
 * The About page's secret section (styles/pages/secret-section.scss).
 *
 * Unlocked (assets/html/eggs-head.html marks the page .secret-unlocked once an
 * egg has been found), it fetches the section's words, assets/secret/secret.html,
 * from this site and nowhere else, puts them under the band, and marks the
 * page .secret-open. Found while on this page, the egg unlocks it when its
 * dialog closes ("eggs-change"). Nothing scrolls by itself.
 *
 * The band's four signs flicker on the first time it comes into view on each
 * visit (.is-lit; with less motion the stylesheet shows them on). Once the
 * section has been at least half in view, or has filled half the screen, it
 * counts as seen and the navbar's dot goes for good.
 *
 * The game, This or That?, reads its questions (a question's words, or a
 * picture in their place, and a line under it if it has one), Miller's picks,
 * the score bands, the handle and its note, and its own labels from the
 * fragment's markup, shows the handle as written, as plain text and never a
 * link, and keeps the visitor's answers in localStorage ("this-or-that-v2").
 * Where Miller's pick is "random" it is drawn once a game, A or B with equal
 * chance, and kept with the answers, so a reload shows the same picks; "Play
 * again" draws again. A game saved under the old key ("this-or-that", five
 * questions) is dropped, and that visitor starts afresh. Nothing is sent
 * anywhere.
 */
(function () {
  var root = document.documentElement, mount = document.querySelector(".secret-mount");
  if (!mount) return;
  var host = mount.querySelector(".secret-host"), band = mount.querySelector(".secret-band");
  var started = false;

  function offset() {
    var m = document.querySelector('meta[name="quarto:offset"]');
    return m ? m.getAttribute("content") : "./";
  }
  function lessMotion() { return window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches; }

  function start() {
    if (started || !root.classList.contains("secret-unlocked")) return;
    started = true;
    lights();
    fetch(offset() + "assets/secret/secret.html", { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })
      .then(function (html) {
        host.innerHTML = html;
        root.classList.add("secret-open");
        var section = host.querySelector(".secret");
        if (section) watchSeen(section);
        var game = host.querySelector(".tot");
        if (game) play(game);
      })
      .catch(function () { started = false; });
  }

  function lights() {
    if (!band || lessMotion()) return;
    if (!("IntersectionObserver" in window)) { band.classList.add("is-lit"); return; }
    var io = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) { band.classList.add("is-lit"); io.disconnect(); }
    });
    io.observe(band);
  }

  function watchSeen(section) {
    if (!root.classList.contains("secret-unseen") || !("IntersectionObserver" in window)) return;
    var steps = [];
    for (var i = 0; i <= 20; i++) steps.push(i / 20);
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= window.innerHeight / 2)) {
          if (window.eggs) window.eggs.seen();
          io.disconnect();
        }
      });
    }, { threshold: steps });
    io.observe(section);
  }

  // ── This or That? ──
  function play(game) {
    var label = game.dataset;
    var qs = [].map.call(game.querySelectorAll(".tot__data > li"), function (li) {
      var img = li.querySelector("img[data-img]");
      return { q: text(li, "[data-q]"), A: text(li, "[data-a]"), B: text(li, "[data-b]"), note: text(li, "[data-note]"),
               img: img ? { src: img.getAttribute("src"), alt: img.getAttribute("alt") || "", width: img.getAttribute("width"), height: img.getAttribute("height") } : null,
               pick: li.getAttribute("data-pick"), random: li.getAttribute("data-pick") === "random" };
    });
    var bands = [].map.call(game.querySelectorAll(".tot__bands > li"), function (li) {
      return { from: +li.getAttribute("data-from"), to: +li.getAttribute("data-to"), title: text(li, "[data-title]"), line: text(li, "[data-line]") };
    });
    var invite = text(game, "[data-invite]"), handle = text(game, "[data-handle]"), handleNote = text(game, "[data-handle-note]");
    var board = game.querySelector(".tot__board"), live = game.querySelector(".tot__live");
    var KEY = "this-or-that-v2", OLD = "this-or-that", answers = [], draws = {};
    load();

    function text(el, sel) { var e = el.querySelector(sel); return e ? e.textContent.trim() : ""; }
    function ab(x) { return x === "A" || x === "B"; }
    function draw() { return Math.random() < 0.5 ? "A" : "B"; }
    // Miller's pick for each "random" question, drawn anew.
    function drawAll() {
      draws = {};
      qs.forEach(function (item, i) { if (item.random) draws[i] = draw(); });
    }
    function load() {
      var v = {};
      try { localStorage.removeItem(OLD); v = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (e) {}
      answers = Array.isArray(v.answers) ? v.answers.filter(ab).slice(0, qs.length) : [];
      var saved = v.draws || {}, whole = true;
      drawAll();
      qs.forEach(function (item, i) { if (item.random) { if (ab(saved[i])) draws[i] = saved[i]; else whole = false; } });
      if (!whole) { answers = []; save(); }   // draws lost or never made: a new game, kept from now
    }
    function save() { try { localStorage.setItem(KEY, JSON.stringify({ answers: answers, draws: draws })); } catch (e) {} }
    function pickOf(i) { return qs[i].random ? draws[i] : qs[i].pick; }
    function el(tag, cls, words) {
      var e = document.createElement(tag);
      if (cls) e.className = cls;
      if (words != null) e.textContent = words;
      return e;
    }
    function say(words) { live.textContent = ""; setTimeout(function () { live.textContent = words; }, 30); }
    function progress(k, panel) {
      var row = el("div", "tot__progress");
      var count = el("p", "tot__count", k + " / " + qs.length);
      count.id = "tot-count";
      row.appendChild(count);
      var sq = el("span", "tot__squares");
      sq.setAttribute("aria-hidden", "true");
      for (var i = 0; i < qs.length; i++) sq.appendChild(el("i", i < k ? "is-on" : null));
      row.appendChild(sq);
      panel.appendChild(row);
    }
    function panel(extra) {
      board.textContent = "";
      var p = el("div", "tot__panel" + (extra ? " " + extra : ""));
      board.appendChild(p);
      return p;
    }

    function picture(img, cls) {
      var e = el("img", cls);
      e.src = img.src; e.alt = img.alt;
      if (img.width) e.width = +img.width;
      if (img.height) e.height = +img.height;
      e.decoding = "async";
      return e;
    }

    function question(k, focus) {
      var item = qs[k], p = panel();
      progress(k + 1, p);
      // The question's words, or its picture in their place; a picture without
      // words, the options are named by the count line instead.
      if (item.img) p.appendChild(picture(item.img, "tot__image"));
      else {
        var q = el("p", "tot__question", item.q);
        q.id = "tot-q";
        p.appendChild(q);
      }
      if (item.note) {
        var note = el("p", "tot__note", item.note);
        note.id = "tot-note";
        p.appendChild(note);
      }
      var opts = el("div", "tot__options");
      opts.setAttribute("role", "group");
      opts.setAttribute("aria-labelledby", item.img ? "tot-count" : "tot-q");
      if (item.note) opts.setAttribute("aria-describedby", "tot-note");
      var buttons = ["A", "B"].map(function (o) {
        var b = el("button", "tot__option");
        b.type = "button";
        b.setAttribute("data-opt", o);
        var letter = el("span", "tot__letter", o);
        letter.setAttribute("aria-hidden", "true");
        b.appendChild(letter);
        b.appendChild(el("span", "tot__text", item[o]));
        b.appendChild(el("span", "tot__tags"));
        b.addEventListener("click", function () { pick(k, o, buttons, after); });
        opts.appendChild(b);
        return b;
      });
      p.appendChild(opts);
      var after = el("div", "tot__after");
      after.hidden = true;
      p.appendChild(after);
      if (answers[k]) reveal(k, buttons, after, false);
      else if (focus) buttons[0].focus();
    }

    function pick(k, o, buttons, after) {
      if (answers[k]) return;   // a pick, once made, stays
      answers[k] = o;
      answers.length = k + 1;
      save();
      reveal(k, buttons, after, true);
    }

    function reveal(k, buttons, after, focus) {
      var item = qs[k], you = answers[k], miller = pickOf(k), same = you === miller;
      buttons.forEach(function (b) {
        var o = b.getAttribute("data-opt"), tags = b.querySelector(".tot__tags");
        b.disabled = true;
        if (o === miller) { b.classList.add("is-miller"); tags.appendChild(el("span", "tot__tag tot__tag--miller", label.miller)); }
        if (o === you) { b.classList.add("is-you"); tags.appendChild(el("span", "tot__tag tot__tag--you", label.you)); }
      });
      var verdict = el("p", "tot__verdict " + (same ? "is-same" : "is-different"), same ? label.same : label.different);
      var next = el("button", "tot__button tot__button--next", label.next);
      next.type = "button";
      next.addEventListener("click", function () {
        if (k + 1 < qs.length) question(k + 1, true);
        else result(true);
      });
      after.textContent = "";
      after.appendChild(verdict);
      after.appendChild(next);
      after.hidden = false;
      if (focus) {
        next.focus();
        say(label.you + ": " + item[you] + " " + label.miller + ": " + item[miller] + " " + verdict.textContent);
      }
    }

    function result(focus) {
      var p = panel("tot__panel--result"), score = 0;
      qs.forEach(function (item, i) { if (answers[i] === pickOf(i)) score++; });
      var b = bands.filter(function (x) { return score >= x.from && score <= x.to; })[0] || { title: "", line: "" };
      progress(qs.length, p);
      var row = el("div", "tot__score-row");
      var s = el("p", "tot__score", score + " / " + qs.length);
      s.tabIndex = -1;
      row.appendChild(s);
      row.appendChild(el("p", "tot__band-title", b.title));
      p.appendChild(row);
      p.appendChild(el("p", "tot__band-line", b.line));
      qs.forEach(function (item, i) {
        if (answers[i] === pickOf(i)) return;
        // the question's words, or its picture, small, where they would be
        p.appendChild(item.img ? picture(item.img, "tot__diff-img") : el("p", "tot__diff-q", item.q));
        var d = el("div", "tot__diff");
        [["you", answers[i]], ["miller", pickOf(i)]].forEach(function (w) {
          var c = el("div", "tot__pick tot__pick--" + w[0]);
          c.appendChild(el("span", "tot__pick-label", label[w[0]]));
          c.appendChild(el("p", null, item[w[1]]));
          d.appendChild(c);
        });
        p.appendChild(d);
      });
      if (invite) p.appendChild(el("p", "tot__invite", invite));
      var end = el("div", "tot__end");
      var insLine = el("p", "tot__ins");
      insLine.appendChild(el("span", "tot__handle", handle));
      if (handleNote) {
        insLine.appendChild(document.createTextNode(" "));
        insLine.appendChild(el("span", "tot__handle-note", handleNote));
      }
      end.appendChild(insLine);
      var again = el("button", "tot__button tot__button--ghost", label.again);
      again.type = "button";
      again.addEventListener("click", function () { answers = []; drawAll(); save(); question(0, true); });
      end.appendChild(again);
      p.appendChild(end);
      if (focus) {
        s.focus();
        say(s.textContent + " " + b.title + " " + b.line);
      }
    }

    if (answers.length >= qs.length) result(false);
    else question(answers.length, false);
  }

  start();
  document.addEventListener("eggs-change", start);
})();
