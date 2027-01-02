(function () {
  try {
    var t = window.localStorage.getItem('tpg_theme_v1');
    if (t === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
      var m = document.getElementById('meta-theme-color');
      if (m) m.setAttribute('content', '#141311');
    }
    if (window.localStorage.getItem('tpg_cloud_was_signed_in_v1') === '1') {
      document.documentElement.setAttribute('data-auth-restoring', '1');
    }
  } catch (_) {}
})();
