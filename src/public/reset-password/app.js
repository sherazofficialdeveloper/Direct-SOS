(function () {
  var params = new URLSearchParams(window.location.search);
  var token = (params.get('token') || '').trim();
  var form = document.getElementById('reset-form');
  var msg = document.getElementById('status-msg');
  var btn = document.getElementById('submit-btn');
  var appLink = document.getElementById('open-app-link');

  if (token && appLink) {
    appLink.href = 'directsos://reset-password?token=' + encodeURIComponent(token);
  }

  function showMessage(text, isError) {
    msg.textContent = text;
    msg.className = 'msg ' + (isError ? 'err' : 'ok');
  }

  if (!token) {
    showMessage('Reset token is missing from this URL.', true);
    if (btn) btn.disabled = true;
    return;
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var p1 = document.getElementById('new-password').value;
    var p2 = document.getElementById('confirm-password').value;
    if (!p1 || p1.length < 8) {
      showMessage('Password must be at least 8 characters.', true);
      return;
    }
    if (p1 !== p2) {
      showMessage('Passwords do not match.', true);
      return;
    }
    btn.disabled = true;
    try {
      var res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: token, password: p1 }),
      });
      var payload = await res.json().catch(function () { return {}; });
      if (!res.ok || payload.success === false) {
        showMessage(payload.message || 'Unable to reset password.', true);
        btn.disabled = false;
        return;
      }
      showMessage(payload.message || 'Password updated successfully. You may now sign in.', false);
      form.reset();
    } catch (_err) {
      showMessage('Network error while resetting password. Please retry.', true);
      btn.disabled = false;
    }
  });
})();

