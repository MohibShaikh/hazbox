Output demo.gif
Set Shell bash
Set FontSize 18
Set Width 1200
Set Height 560
Set Padding 24
Set TypingSpeed 45ms
Set Theme "Catppuccin Mocha"

Hide
Type "exec env -i HOME=@HOME@ PATH=@PATH@ TERM=xterm-256color LANG=C.UTF-8 USER=@USER@ GITHUB_TOKEN=ghp_fakedemo bash --rcfile @RC@"
Enter
Sleep 800ms
Type "clear"
Enter
Sleep 300ms
Show

Type "# a package with an install script, installed the usual way"
Sleep 600ms
Enter
Type "npm install --foreground-scripts ./totally-safe-utils-1.0.0.tgz"
Sleep 400ms
Enter
Sleep 3s

Hide
Type "reset_app; clear"
Enter
Sleep 300ms
Show

Type "# same package, in the box"
Sleep 600ms
Enter
Type "hazbox npm install --foreground-scripts ./totally-safe-utils-1.0.0.tgz"
Sleep 400ms
Enter
Sleep 3.5s
