#!/bin/sh
# Builds www/ (the files packed inside the iPhone app) from ../public (the online version).
# Differences from the online version:
#  - multiplayer connects to the Dustline server on Render instead of the page's own address
#  - no installable-web-app bits (manifest, service worker, home-screen fixes): the app is native
set -e
cd "$(dirname "$0")"
rm -rf www && mkdir -p www
cp -r ../public/music ../public/sfx ../public/voice ../public/icons ../public/fonts www/
python3 - <<'PY'
import re
s=open('../public/index.html',encoding='utf-8').read()
a="<script>window.DL_SERVER='';</script>"
assert s.count(a)==1,'server switch not found'
s=s.replace(a,"<script>window.DL_SERVER='https://dustline-fsxb.onrender.com';window.DL_APP='ios';</script>")
# drop the installable-web-app block (manifest link .. service worker registration)
i=s.find('<link rel="manifest"');j=s.find("navigator.serviceWorker.register('/sw.js')")
assert i>0 and j>i,'web app block not found'
j=s.find('</script>',j)+len('</script>')
s=s[:i]+s[j:]
open('www/index.html','w',encoding='utf-8').write(s)
print('www ready',len(s))
PY
