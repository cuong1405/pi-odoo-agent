# Pi
export PATH="/home/ubuntu/.pi/agent/bin:$PATH"
export PATH="$HOME/.local/bin:$PATH"
export ODOO_BROWSER_BIN=/snap/chromium/current/usr/lib/chromium-browser/chrome

# Odoo development environment
alias pi-new="tmux new -s pi 'bwrap-pi.sh'"
alias pi-continue="tmux attach -t pi"
