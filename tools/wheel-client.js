      /* ---------- spin wheel (server-side: 1 spin/day, 10% win $0.03/$0.05, else empty) ---------- */
      var WHEEL_LABELS = ["پوچ", "$0.03", "پوچ", "$0.05", "پوچ", "پوچ", "$0.03", "پوچ"];
      var WHEEL_PRIZES = [0, 3, 0, 5, 0, 0, 3, 0];
      var WHEEL_COLORS = ["#1663c7", "#8c6d1f", "#0d4d99", "#6e2b2b", "#1663c7", "#8c6d1f", "#0d4d99", "#6e2b2b"];
      var wheelRot = 0, wheelSpunToday = false, wheelSpinning = false;
      (function buildWheel(){
        var w = $("wheel");
        var stops = [];
        for (var i = 0; i < 8; i++) stops.push(WHEEL_COLORS[i] + " " + (i * 45) + "deg " + ((i + 1) * 45) + "deg");
        w.style.background = "conic-gradient(from -22.5deg, " + stops.join(",") + ")";
        for (var j = 0; j < 8; j++){
          var seg = document.createElement("div");
          seg.className = "wseg";
          seg.style.transform = "rotate(" + (j * 45) + "deg)";
          var sp = document.createElement("span");
          sp.textContent = WHEEL_LABELS[j];
          seg.appendChild(sp);
          w.appendChild(seg);
        }
        var hub = document.createElement("div");
        hub.className = "hub"; hub.textContent = "شانس";
        w.appendChild(hub);
      })();
      function wheelHeaders(){
        var tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
        var h = { "Content-Type": "application/json" };
        if (tg && tg.initData) h["X-Telegram-Init-Data"] = tg.initData;
        else {
          var gid = null;
          try { gid = localStorage.getItem("casino-guest-id"); } catch (e) {}
          if (!gid) {
            gid = "g" + Math.random().toString(36).slice(2, 12);
            try { localStorage.setItem("casino-guest-id", gid); } catch (e) {}
          }
          h["X-Guest-Id"] = gid;
        }
        return h;
      }
      function wheelStatus(){
        fetch("/api/wheel/status", { headers: wheelHeaders() })
          .then(function(r){ return r.json(); })
          .then(function(j){
            if (j.error) { $("spinNote").textContent = "گردونه فقط داخل مینی‌اپ تلگرام کار می‌کند."; return; }
            if (typeof j.coins === "number") { balance = j.coins; renderBalance(); }
            if (j.spun) {
              wheelSpunToday = true;
              $("spinBtn").disabled = true;
              $("spinNote").textContent = j.prize > 0
                ? "چرخش امروز را انجام داده‌ای؛ جایزه‌ات " + fmtUsd(j.prize) + " بود. فردا دوباره بیا."
                : "چرخش امروز را انجام داده‌ای؛ این بار پوچ بود. فردا دوباره بیا.";
            } else {
              $("spinNote").textContent = "یک چرخش در روز؛ معمولاً پوچ است، گاهی $0.03 یا $0.05 می‌بری.";
            }
          })
          .catch(function(){ $("spinNote").textContent = "گردونه فعلاً در دسترس نیست؛ بعداً دوباره تلاش کن."; });
      }
      $("spinBtn").addEventListener("click", function(){
        if (wheelSpinning) return;
        if (wheelSpunToday){ toast("چرخش امروز استفاده شده است"); return; }
        wheelSpinning = true;
        this.disabled = true;
        fetch("/api/wheel/spin", { method: "POST", headers: wheelHeaders() })
          .then(function(r){ return r.json(); })
          .then(function(j){
            if (j.error) {
              wheelSpinning = false;
              $("spinBtn").disabled = false;
              toast(j.error);
              return;
            }
            if (j.alreadySpun) {
              wheelSpinning = false;
              wheelSpunToday = true;
              $("spinNote").textContent = "چرخش امروز قبلاً استفاده شده است.";
              return;
            }
            var prize = j.prize || 0;
            var candidates = [];
            WHEEL_PRIZES.forEach(function(p, i){ if (p === prize) candidates.push(i); });
            var idx = candidates[Math.floor(Math.random() * candidates.length)];
            var desired = (360 - idx * 45) % 360;
            var delta = ((desired - (wheelRot % 360)) % 360 + 360) % 360;
            wheelRot += 360 * 5 + delta;
            $("wheel").style.transform = "rotate(" + wheelRot + "deg)";
            setTimeout(function(){
              wheelSpinning = false;
              wheelSpunToday = true;
              if (prize > 0) {
                balance = j.coins;
                renderBalance();
                $("spinNote").textContent = "آفرین! " + fmtUsd(prize) + " از گردونه بردی و به موجودی‌ات اضافه شد.";
                toast("گردونه: +" + fmtUsd(prize));
              } else {
                $("spinNote").textContent = "پوچ! این بار چیزی نبردی؛ فردا دوباره شانس داری.";
                toast("گردونه: پوچ");
              }
            }, 4800);
          })
          .catch(function(){
            wheelSpinning = false;
            $("spinBtn").disabled = false;
            toast("خطا در چرخش؛ دوباره تلاش کن");
          });
      });
