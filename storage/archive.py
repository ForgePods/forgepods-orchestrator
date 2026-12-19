"""Archive a live, untrusted project without following links into the storage helper."""
import gzip
import hashlib
import os
import shutil
import stat
import tarfile

MAX_BYTES = 1024 ** 3
MAX_ARCHIVE = 1536 * 1024 ** 2
MAX_ENTRIES = 250_000


def child(root, name):
    if any(part in ("", ".", "..") for part in name.split("/")) or "\0" in name:
        raise ValueError("invalid project path")
    return root / name


def walk(root, output=None):
    """Hash metadata on each scan. If writing, open each file relative to its pinned parent."""
    signature = hashlib.sha256()
    used = count = 0

    def visit(fd, prefix):
        nonlocal used, count
        for name in sorted(os.listdir(fd)):
            relative = prefix + name
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            count += 1
            if count > MAX_ENTRIES:
                raise ValueError("too many entries")
            signature.update(repr((relative, info.st_ino, info.st_mode, info.st_size,
                                   info.st_mtime_ns, info.st_ctime_ns)).encode())
            entry = tarfile.TarInfo(relative)
            entry.mode = info.st_mode & 0o777
            entry.mtime = info.st_mtime
            entry.pax_headers = {"mtime": str(info.st_mtime)}
            if stat.S_ISLNK(info.st_mode):
                entry.type = tarfile.SYMTYPE
                entry.linkname = os.readlink(name, dir_fd=fd)
                if output:
                    output.addfile(entry)
            elif stat.S_ISDIR(info.st_mode):
                entry.type = tarfile.DIRTYPE
                if output:
                    output.addfile(entry)
                directory = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    visit(directory, relative + "/")
                finally:
                    os.close(directory)
            elif stat.S_ISREG(info.st_mode):
                used += info.st_size
                if used > MAX_BYTES:
                    raise ValueError("project exceeds workspace capacity")
                if output:
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                    with os.fdopen(os.open(name, flags, dir_fd=fd), "rb") as source:
                        current = os.fstat(source.fileno())
                        if not stat.S_ISREG(current.st_mode) or not os.path.samestat(info, current):
                            raise ValueError("file changed during save")
                        entry.size = info.st_size
                        output.addfile(entry, source)
            elif not (stat.S_ISSOCK(info.st_mode) or stat.S_ISFIFO(info.st_mode)):
                raise ValueError("unsupported project entry")

    directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        visit(directory, "")
    finally:
        os.close(directory)
    return signature.digest(), used


def pack(root, file):
    with gzip.GzipFile(fileobj=file, mode="wb", compresslevel=1, mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|", stream=True, format=tarfile.PAX_FORMAT) as output:
            signature, used = walk(root, output)
    if file.tell() > MAX_ARCHIVE or walk(root)[0] != signature:
        raise ValueError("oversized or changing project")
    return signature, used


def unpack(file, root):
    """Only into a fresh private staging tree. No archive links exist during file writes."""
    links, directories = [], []
    used = 0
    with tarfile.open(fileobj=file, mode="r|gz", stream=True) as archive:
        for count, entry in enumerate(archive, 1):
            dest = child(root, entry.name)
            used += entry.size
            if count > MAX_ENTRIES or used > MAX_BYTES or entry.size < 0:
                raise ValueError("invalid snapshot size")
            if entry.isdir():
                dest.mkdir(mode=0o700)
                directories.append((dest, entry))
            elif entry.issym():
                links.append((dest, entry.linkname))
            elif entry.type == tarfile.REGTYPE:
                with archive.extractfile(entry) as source, dest.open("xb") as target:
                    shutil.copyfileobj(source, target)
                metadata(dest, entry)
            else:
                raise ValueError("invalid snapshot member")
    # Existing parents must be real directories from the first pass.
    parents = {root, *(path for path, _ in directories)}
    for dest, target in links:
        if dest.parent not in parents:
            raise ValueError("invalid link parent")
        dest.symlink_to(target)
    for dest, entry in reversed(directories):
        metadata(dest, entry)


def metadata(path, entry):
    path.chmod(entry.mode & 0o777)
    os.utime(path, (entry.mtime, entry.mtime))
