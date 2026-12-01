hazbox() { node $HAZBOX_REPO/bin/hazbox.mjs "$@"; }
reset_app() { rm -rf node_modules package-lock.json; echo '{"name":"app","private":true}' > package.json; }
cd ~/app && reset_app
PS1='\[\e[1;36m\]~/app\[\e[0m\] $ '
