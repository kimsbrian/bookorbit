;(function () {
  var app = document.getElementById('app')
  if (!app || app.children.length > 0) return
  app.innerHTML =
    '<div style="max-width:520px;margin:40px auto;padding:20px;font-family:Georgia,serif;color:#000;background:#fff;border:2px solid #000">' +
    '<h1 style="margin:0 0 10px;font-size:22px">BookOrbit</h1>' +
    '<p style="margin:0 0 16px;font-size:16px;line-height:1.4">This browser cannot load the full BookOrbit web app. If you are on a Kindle or Kobo, open the lightweight portal instead.</p>' +
    '<a href="/kindle" style="display:inline-block;margin:0 8px 8px 0;padding:12px 18px;background:#000;color:#fff;text-decoration:none;font-weight:700">Open Kindle Portal</a>' +
    '<a href="/kobo" style="display:inline-block;margin:0 0 8px 0;padding:12px 18px;background:#fff;color:#000;border:2px solid #000;text-decoration:none;font-weight:700">Open Kobo Portal</a>' +
    '</div>'
})()
