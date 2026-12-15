## Decisions

Share a message-task yield between WebGL2 shader polling and the compositor's sequence of drawables. A message task lets the browser process other work, including in a hidden tab. Close both ports after delivery. Retain the timer yield in hosts without `MessageChannel`.

The warmup still compiles and draws the same variants before startup continues. The browser can defer the first displayed frame while the tab is hidden.
