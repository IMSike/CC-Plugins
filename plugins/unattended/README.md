# unattended

Sessions nobody watches. Displayed text is in French for now.

In bypass mode, Claude Code still asks a person before some shell commands: a removal it cannot check (`rm -rf "$(…)"`, `rm -rf "$X"/`), a command it cannot read, an `ask` rule of the settings, the read block, a hook's or a plugin's ask. Nobody answers in an unattended session, and Claude Code refuses on its own only a removal it cannot check, after two minutes, and not in every case. This plugin turns each of those questions, at once, into a refusal the model reads, with Claude Code's own reason, and the session goes on. It never allows anything, and outside bypass mode it does nothing. A journal of the refusals is kept in the plugin's data folder (turn it off in `/config`).

Requires Claude Code 2.1.332 or later (function hooks, early access).

```text
/plugin marketplace add IMSike/CC-Plugins
/plugin install unattended@cc-plugins
```

Documentation: [English](../../docs/en/plugins/unattended.md) · [Français](../../docs/fr/plugins/unattended.md)
