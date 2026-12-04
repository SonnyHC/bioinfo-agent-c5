import gzip
import bz2
import lzma
import json
import os
import shutil
import sys
import tarfile
import zipfile


def read_archive(path, query, destination):
    offset = int(query.get('offset', 0))
    limit = max(1, min(150, int(query.get('limit', 30))))
    keyword = str(query.get('query', '')).casefold()
    wanted = query.get('member') if destination else None
    found = []
    matched = 0

    def consume(name, size, open_member):
        nonlocal matched
        if wanted is not None:
            if name != wanted:
                return
            with open_member() as src, open(destination, 'xb') as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
            return {'extracted': True}
        if keyword not in name.casefold():
            return
        if offset <= matched < offset + limit:
            found.append({'path': name, 'bytes': size})
        matched += 1
        if matched > offset + limit:
            return page(True)

    def page(more):
        return {'text': '\n'.join(i['path'] for i in found) or '此范围没有匹配的文件。',
                'location': os.path.basename(path) + ' · 成员清单', 'members': found,
                'nextOffset': offset + len(found) if more else None}

    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            for item in z.infolist():
                if item.is_dir():
                    continue
                result = consume(item.filename, item.file_size, lambda: z.open(item))
                if result:
                    return result
    elif tarfile.is_tarfile(path):
        with tarfile.open(path, 'r|*') as t:
            for item in t:
                if item.isfile():
                    result = consume(item.name, item.size, lambda: t.extractfile(item))
                    if result:
                        return result
    else:
        suffix = path.lower().rsplit('.', 1)[-1]
        opener = {'gz': gzip.open, 'bgz': gzip.open, 'bz2': bz2.open, 'xz': lzma.open}.get(suffix)
        if not opener:
            raise ValueError('此压缩包需要对应格式的读取器。')
        result = consume(os.path.basename(path).rsplit('.', 1)[0], None, lambda: opener(path, 'rb'))
        if result:
            return result
    if wanted:
        raise ValueError('压缩包中没有这个成员，请按清单中的完整路径选择。')
    return page(False)


if __name__ == '__main__':
    try:
        output = read_archive(sys.argv[1], json.loads(sys.argv[2]), sys.argv[3])
    except (OSError, ValueError, RuntimeError, EOFError, tarfile.TarError, zipfile.BadZipFile) as error:
        output = {'error': '压缩包读取失败：' + str(error)}
    print(json.dumps(output, ensure_ascii=True))
