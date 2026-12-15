# Getting Work Back From A Backup

Before the prune deletes an old folder holding Git work that exists nowhere else, it saves that work in one backup in the root's `expiring-backups` folder, named after the folder and the date, and deletes the backup once it is 60 days old. Only the Git work is saved, never ignored files or anything else in the folder.

To get work back, open the backup's `RESTORE.md` and follow it, into a new folder such as a task folder from `new`. It names the folder the work came from, each numbered part, which is one repository or working tree, and the ordinary Git commands and file copies that put each part back. A part can hold:

- `refs.bundle`, a Git bundle of the commits on no remote-tracking branch, stashes included
- `refs.txt`, every branch, tag, and other ref the repository had
- `remotes.config`, its remotes
- `staged.patch`, the staged changes
- `files`, the changed and untracked files as they were, in their own layout

Move what is worth keeping into its project before the backup expires.
