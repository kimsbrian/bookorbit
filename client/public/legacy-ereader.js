;(function () {
  var app = document.getElementById('app')
  if (!app || app.children.length > 0) return
  app.innerHTML =
    '<div style="max-width:520px;margin:40px auto;padding:20px;font-family:Georgia,serif;color:#000;background:#fff;border:2px solid #000">' +
    '<h1 style="margin:0 0 10px;font-size:22px">BookOrbit</h1>' +
    '<p style="margin:0 0 16px;font-size:16px;line-height:1.4">This browser cannot load the full BookOrbit web app. If you are on a Kindle or Kobo, use the lightweight e-reader portal instead.</p>' +
    '<a href="/ereader" style="display:inline-block;padding:12px 18px;background:#000;color:#fff;text-decoration:none;font-weight:700">Open E-Reader Portal</a>' +
    '</div>'
})()
