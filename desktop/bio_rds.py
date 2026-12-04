"""Decode R's serialized data with rdata: no evaluation of R closures or user code."""
import warnings
from types import SimpleNamespace
import numpy as np
import pandas as pd
import rdata


def answer(text,where,cursor=None):
    return dict(text=text,location=where,nextOffset=cursor)


def frame_rows(frame,q,where):
    start=q['offset']
    col=q.get('column')
    if col:
        if col not in frame.columns: raise ValueError('元数据中没有字段 '+col)
        series=frame[col]
        counts=series.value_counts(dropna=False)
        end=min(start+q['limit'],len(counts))
        body='\n'.join(f'{k}\t{v}' for k,v in counts.iloc[start:end].items())
        return answer(f'{len(frame)} 条记录，按 {col} 分为 {len(counts)} 组。\n分组\t记录数\n'+body,where+' · '+col,end if end<len(counts) else None)
    end=min(start+q['limit'],len(frame))
    cols=list(frame.columns[:8])
    subset=frame.iloc[start:end,:len(cols)]
    text='\t'.join(['条目',*[str(k) for k in cols]])+'\n'+subset.to_csv(index=True, header=False,sep='\t')
    return answer(text,where+f' · 行 {start+1}–{end}',end if end<len(frame) else None)


def labels(mapping,layer):
    if hasattr(mapping,'coords') and len(mapping.dims)==2:
        axis,levels=mapping.dims
        if axis not in mapping.coords or levels not in mapping.coords: return None
        layers=list(mapping.coords[levels].values)
        if layer not in layers: return None
        return mapping.coords[axis].values[np.asarray(mapping[:,layers.index(layer)],dtype=bool)]
    return None


def read_rds(p,q):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        obj=rdata.read_rda(p) if p.suffix.lower() in ('.rda','.rdata') else rdata.read_rds(p)
    if isinstance(obj,SimpleNamespace) and hasattr(obj,'assays') and hasattr(obj,'meta.data'):
        meta=getattr(obj,'meta.data')
        active=list(getattr(obj,'active.assay',[]))
        key=active[0] if active else next(iter(obj.assays))
        assay=obj.assays[key]
        layers=vars(assay).get('layers') or {k:v for k,v in vars(assay).items() if k in ('counts','data','scale.data') and v is not None}
        layer=q.get('sheet') or next((k for k in layers if str(k).startswith('counts')),next(iter(layers),None))
        if layer not in layers: raise ValueError('该 assay 没有所选 layer。')
        mat=layers[layer]
        dims=tuple(int(v) for v in getattr(mat,'Dim',getattr(mat,'shape',())))
        dims_text=(f'，维度 {dims[0]} 个特征 × {dims[1]} 个细胞' if len(dims)==2 else '')
        info=f'Seurat · {len(meta)} 个细胞；默认 assay {key}，layer {layer}{dims_text}。\n层：'+', '.join(layers)+'\n元数据字段：'+', '.join(map(str,meta.columns[:70]))
        if q['query']:
            if len(dims)!=2: raise ValueError('此 Seurat layer 的矩阵编码尚未支持。')
            names=getattr(mat,'Dimnames',[None,None])
            features=names[0] if names[0] is not None else labels(getattr(assay,'features',None),layer)
            cells=names[1] if names[1] is not None else labels(getattr(assay,'cells',None),layer)
            if features is None and hasattr(mat,'coords') and mat.dims[0] in mat.coords: features=mat.coords[mat.dims[0]]
            if features is None: raise ValueError('所选 layer 没有可读取的特征名称。')
            gene=next((i for i,v in enumerate(np.asarray(features)) if str(v).casefold()==q['query'].casefold()),None)
            if gene is None: return answer(info+'\n所选 layer 中没有该特征。',p.name+' · '+str(layer))
            start=q['offset'];end=min(start+q['limit'],dims[1])
            lines=[]
            for c in range(start,end):
                if hasattr(mat,'p') and hasattr(mat,'i') and hasattr(mat,'x'):
                    lo,hi=int(mat.p[c]),int(mat.p[c+1]);v=np.asarray(mat.x[lo:hi])[mat.i[lo:hi]==gene].sum()
                elif hasattr(mat,'shape'): v=np.asarray(mat)[gene,c]
                else: raise ValueError('此 Seurat layer 的矩阵编码尚未支持。')
                lines.append(f'{cells[c] if cells is not None else c+1}\t{v}')
            return answer(info+'\n特征 '+q['query']+'\n细胞\t原值\n'+'\n'.join(lines),
                          f'{p.name} · {key}/{layer} · 细胞 {start+1}–{end}',end if end<dims[1] else None)
        if q['action']=='inspect' and not q.get('column'):return answer(info,p.name+' · assays, meta.data')
        return frame_rows(meta,q,p.name+' · meta.data')
    if isinstance(obj,pd.DataFrame):
        if q['action']=='inspect' and not q.get('column'):
            return answer(f'R data.frame：{obj.shape[0]} 行，{obj.shape[1]} 列。\n' + ', '.join(map(str,obj.columns[:100])),p.name)
        return frame_rows(obj,q,p.name)
    if isinstance(obj,dict):
        key=q.get('sheet')
        if key:
            if key not in obj: raise ValueError('R 对象中没有该成员。')
            obj=obj[key]
            if isinstance(obj,pd.DataFrame): return frame_rows(obj,q,p.name+' · '+key)
        else:
            keys=list(obj); start=q['offset'];end=min(start+q['limit'],len(keys))
            return answer('R 命名列表：\n'+'\n'.join(map(str,keys[start:end])),p.name,end if end<len(keys) else None)
    if isinstance(obj,(np.ndarray,list)) or hasattr(obj,'dims'):
        array=np.asarray(obj)
        if q['action']=='inspect': return answer('R 数据数组 · 形状 '+str(array.shape),p.name)
        start=q['offset'];end=min(start+q['limit'],len(array))
        return answer(str(array[start:end])[:8000],p.name+f' · 首轴 {start+1}–{end}',end if end<len(array) else None)
    return answer('R 对象类型 '+type(obj).__name__+'。此对象没有已支持的表格或矩阵结构。',p.name)
