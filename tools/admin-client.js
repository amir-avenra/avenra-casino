      /* ================= ADMIN DASHBOARD (server-verified) =================
         The entry button is only shown when the server says this user is an
         admin (authed.isAdmin). Every admin call re-sends initData and the
         server re-verifies it + TELEGRAM_ADMIN_IDS. Destructive actions
         (subtract, ban) ask for confirmation first. */
      function pkShowAdmin(){
        showView('games');
        document.querySelectorAll('.view').forEach(function(v){ v.classList.remove('on'); });
        $('view-admin').classList.add('on');
        window.scrollTo({ top: 0 });
        admLoadStats();
        admLoadLog();
      }
      var adminEntryBtn = document.getElementById('adminEntryBtn');
      if (adminEntryBtn) adminEntryBtn.addEventListener('click', pkShowAdmin);
      function admApi(path, method, body){
        return fetch(path, {
          method: method,
          headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': PKO.initData || '' },
          body: body ? JSON.stringify(body) : undefined,
        }).then(function(r){
          return r.json().then(function(j){ return { ok: r.ok, status: r.status, json: j }; });
        }).catch(function(e){ return { ok: false, status: 0, json: { error: String(e) } }; });
      }
      function admLoadStats(){
        admApi('/api/admin/stats', 'GET').then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا در گرفتن آمار: ' + (r.json.error || r.status); return; }
          $('admStatUsers').textContent = faNum(r.json.totalUsers);
          $('admStatOnline').textContent = faNum(r.json.onlineNow);
          $('admStatCoins').textContent = fmtUsd(r.json.coinsInCirculation);
          $('admStatBanned').textContent = faNum(r.json.bannedCount);
        });
      }
      var ADM_ACT_FA = { add_coins: 'افزودن دلار', subtract_coins: 'کم‌کردن دلار', ban: 'بن', unban: 'رفع بن' };
      function admLoadLog(){
        admApi('/api/admin/log', 'GET').then(function(r){
          var list = $('admLogList');
          if (!r.ok || !r.json.entries || !r.json.entries.length) {
            list.innerHTML = '<p class="stack-line">هنوز اقدامی ثبت نشده است.</p>';
            return;
          }
          list.innerHTML = '';
          r.json.entries.forEach(function(e){
            var row = document.createElement('div');
            row.className = 'adm-log-row';
            var actFa = ADM_ACT_FA[e.action] || e.action;
            var actCls = (e.action === 'ban' || e.action === 'subtract_coins') ? 'act-ban' : 'act-coins';
            var detail = e.amount != null ? (' · ' + faNum(e.amount) + ' $') : '';
            if (e.reason) detail += ' · ' + e.reason;
            row.innerHTML = '<span class="' + actCls + '">' + actFa + '</span>' +
              ' · کاربر <b>' + e.tgId + '</b>' + detail +
              '<br><span class="when">ادمین ' + (e.admin || '—') + ' · ' + new Date(e.at).toLocaleString('fa-IR') + '</span>';
            list.appendChild(row);
          });
        });
      }
      function admTgId(){ return $('admTgId').value.trim(); }
      function admAmount(){ return Math.round(Number($('admAmount').value) * 100); } // the admin types dollars; the server stores cents
      function admRenderUser(j){
        $('admUserCard').classList.remove('hidden');
        $('admUId').textContent = j.tgId + ' (' + j.userId + ')';
        $('admUCoins').textContent = fmtUsd(j.coins);
        $('admUStatus').textContent = j.banned ? 'بن‌شده' + (j.ban && j.ban.reason ? ' · ' + j.ban.reason : '') : 'فعال';
        $('admUSeat').textContent = (j.seated && j.seated.length)
          ? j.seated.map(function(s){ return s.table + ' · صندلی ' + faNum(s.seat + 1) + ' · ' + faNum(s.stack) + ' چیپ'; }).join('، ')
          : 'سر میز نیست';
        $('admResult').textContent = '';
      }
      $('admLookupBtn').addEventListener('click', function(){
        admApi('/api/admin/user?tgId=' + encodeURIComponent(admTgId()), 'GET').then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          admRenderUser(r.json);
          $('adminStatus').textContent = 'کاربر پیدا شد.';
        });
      });
      $('admAddBtn').addEventListener('click', function(){
        admApi('/api/admin/coins', 'POST', { tgId: admTgId(), amount: admAmount() }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'انجام شد؛ موجودی جدید کاربر: ' + fmtUsd(r.json.coins) + '.';
          admLoadStats(); admLoadLog(); admRenderUser({ tgId: r.json.tgId, userId: r.json.userId, coins: r.json.coins, banned: false, seated: [] });
        });
      });
      $('admSubBtn').addEventListener('click', function(){
        var amt = admAmount();
        if (!confirm('مطمئن هستی ' + fmtUsd(amt) + ' از کاربر ' + admTgId() + ' کم شود؟')) return;
        admApi('/api/admin/coins', 'POST', { tgId: admTgId(), amount: -amt }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'انجام شد؛ موجودی جدید کاربر: ' + fmtUsd(r.json.coins) + '.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admBanBtn').addEventListener('click', function(){
        if (!confirm('مطمئن هستی کاربر ' + admTgId() + ' بن شود؟ او فوراً از میزها بیرون انداخته می‌شود و دیگر نمی‌تواند بازی کند.')) return;
        admApi('/api/admin/ban', 'POST', { tgId: admTgId(), reason: $('admReason').value.trim() || 'بن توسط ادمین' }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'کاربر ' + admTgId() + ' بن شد.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admUnbanBtn').addEventListener('click', function(){
        if (!confirm('رفع بن کاربر ' + admTgId() + ' انجام شود؟')) return;
        admApi('/api/admin/unban', 'POST', { tgId: admTgId() }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'بن کاربر ' + admTgId() + ' رفع شد.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admRefreshBtn').addEventListener('click', function(){ admLoadStats(); admLoadLog(); });
