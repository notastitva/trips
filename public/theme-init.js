(function () {
  try {
    var t = window.localStorage.getItem('tpg_theme_v1');
    if (t === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
      var m = document.getElementById('meta-theme-color');
      if (m) m.setAttribute('content', '#141311');
    }
  } catch (_) {}
})();
