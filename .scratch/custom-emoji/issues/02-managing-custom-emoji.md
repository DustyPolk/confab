# 02: Adding and removing Custom emoji in the app

**What to build:** A page where anyone can add an emoji, and see who added which.

**Blocked by:** 01

**Status:** done

- [x] The page lists every Custom emoji with its picture, name, and who added it, and can be searched by name.
- [x] Adding one takes a picture (chosen, dropped, or pasted) and a name. The name starts as the name of the file, made valid.
- [x] A preview shows it as large as in a Message, on a light and on a dark background.
- [x] Still pictures are made smaller in the browser. A GIF is sent as it is, and one over 256 KB is refused before it is sent.
- [x] Mistakes show beside the field and keep what was chosen.
- [x] The dialog says that everyone in the Workspace sees the name and the picture.
- [x] Removing one asks first, and says that Messages and Reactions will show its name instead. Only those who may remove it see the button.
- [x] The page loads after the first screen.
- [x] It works on a phone, with the keyboard, and with a screen reader.

**Notes**

- Every still picture is drawn again, also a small one, so a photo doesn't tell where it was taken.
- A PNG or WebP that moves is treated like a GIF.
