Output check.gif
Set Shell bash
Set FontSize 18
Set Width 1200
Set Height 650
Set Padding 24
Set Theme "Catppuccin Mocha"

Hide
Type "exec env -i HOME=@HOME@ PATH=@PATH@ TERM=xterm-256color LANG=C.UTF-8 USER=@USER@ GITHUB_TOKEN=ghp_fakedemo SSH_AUTH_SOCK=$SSH_AUTH_SOCK bash --rcfile @RC@"
Enter
Sleep 800ms
Type "clear"
Enter
Sleep 300ms
Show
Type "hazbox check"
Enter
Sleep 4s
Type "hazbox npx hazbox check"
Enter
Sleep 6s
Screenshot check.png
