# x86 boxes: a prompt like the arm64 boxes', and Nix programs on PATH.
PS1='\u@\h:\w\$ '
case ":$PATH:" in *:/usr/local/bin:*) ;; *) PATH="/usr/local/bin:$PATH" ;; esac
