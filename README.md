# VirtualBox applet

<a href="https://extensions.gnome.org/extension/1415/" >
   <img src="/media/get-on-ego.svg" height="100px"/>
</a>

GNOME Shell extension providing a panel menu to start VirtualBox virtual machines and switch between running VMs.

## Features

- Lists VirtualBox VMs asynchronously without blocking GNOME Shell.
- Scrollable VM list for large numbers of virtual machines.
- Marks currently running VMs with a dot in the menu and activates their window on click.
- **Options** submenu:
  - **Sort** — sort VMs alphabetically.
  - **Search** — show a filter input at the top of the menu with keyboard navigation (`Enter`, `Down`, `Esc`).
  - **Running count** — display a superscript badge with the number of running VMs next to the panel icon (updated on window events without background polling).

## Build

```bash
make        # build unpacked extension in build/
make zip    # create distributable .shell-extension.zip via gnome-extensions pack
```

![screenshot](screenshot.png?raw=true)
