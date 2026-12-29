hazbox() { node $HAZBOX_REPO/bin/hazbox.mjs "$@"; }
cd ~/app
echo '{"name":"app","private":true}' > package.json
echo "require('totally-safe-utils'); console.log('app started')" > app.js
PS1='\[\e[1;36m\]~/app\[\e[0m\] $ '
