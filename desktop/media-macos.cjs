// Invoked by /usr/bin/osascript -l JavaScript. Uses only macOS frameworks.
ObjC.import('AppKit');
ObjC.import('PDFKit');
ObjC.import('ImageIO');
ObjC.import('Vision');

function available(object) { return object && !object.isNil(); }
function recognizedText(image) {
  var request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0; // accurate
  request.recognitionLanguages = ['zh-Hans', 'zh-Hant', 'en-US'];
  request.usesLanguageCorrection = false; // preserve sample identifiers and measurements
  var handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(image, $.NSDictionary.dictionary);
  var error = Ref();
  if (!handler.performRequestsError($.NSArray.arrayWithObject(request), error)) {
    throw Error('系统 OCR 未能完成图像识别，请重试。');
  }
  var lines = [];
  for (var i = 0; i < request.results.count; i++) {
    var best = request.results.objectAtIndex(i).topCandidates(1);
    if (best.count) lines.push(ObjC.unwrap(best.objectAtIndex(0).string));
  }
  return lines.join('\n');
}

function rasterPage(page, pixels) {
  var image = page.thumbnailOfSizeForBox($.NSMakeSize(pixels, pixels), 1); // PDF crop box
  return $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation).CGImage;
}
function openImage(provider, index, pixels) {
  var image = $.CGImageSourceCreateThumbnailAtIndex(provider, index, $({
    kCGImageSourceCreateThumbnailFromImageAlways:true,
    kCGImageSourceCreateThumbnailWithTransform:true,
    kCGImageSourceThumbnailMaxPixelSize:pixels
  }));
  if (!$.CGImageGetWidth(image)) throw Error('系统未能解码此图像。');
  return image;
}
function jpegPreview(getImage) {
  // Keep the image and its base64 encoding within one ordinary model request.
  var sizes = [960, 720, 480, 300];
  for (var i = 0; i < sizes.length; i++) {
    var rep = $.NSBitmapImageRep.alloc.initWithCGImage(getImage(sizes[i]));
    var properties = $.NSMutableDictionary.alloc.init;
    properties.setObjectForKey($(0.7), $.NSImageCompressionFactor);
    var data = rep.representationUsingTypeProperties(3, properties); // JPEG
    if (available(data) && data.length && data.length <= 150000) {
      return 'data:image/jpeg;base64,' + ObjC.unwrap(data.base64EncodedStringWithOptions(0));
    }
  }
  throw Error('本页缩略图编码失败。');
}

function run(argv) {
  try {
    var url = $.NSURL.fileURLWithPath(argv[0]);
    var options = JSON.parse(argv[1]);
    var pdf, source, count, dimensions;
    if (options.kind === 'pdf') {
      pdf = $.PDFDocument.alloc.initWithURL(url);
      if (!available(pdf)) throw Error('PDF 结构无效，请检查文件。');
      if (pdf.isLocked) throw Error('此 PDF 已加密，请用密码解锁并另存后读取。');
      count = Number(pdf.pageCount);
    } else {
      source = $.CGImageSourceCreateWithURL(url, $());
      if (!source) throw Error('系统未能解码此图像。');
      count = Number($.CGImageSourceGetCount(source));
      if (!count) throw Error('文件中没有可解码的图像帧，请检查图像格式。');
      if (count) {
        var prop = $.CGImageSourceCopyPropertiesAtIndex(source, Math.min(options.offset, count - 1), $());
        var meta = ObjC.deepUnwrap(ObjC.castRefToObject(prop));
        dimensions = [meta.PixelWidth, meta.PixelHeight];
      }
    }
    var result = {count:count, pages:[], dimensions:dimensions};
    if (options.action === 'inspect') return JSON.stringify(result);
    var end = Math.min(count, options.offset + options.limit);
    for (var n = options.offset; n < end; n++) {
      var page, body = '', method = 'OCR';
      if (pdf) {
        page = pdf.pageAtIndex(n);
        body = ObjC.unwrap(page.string) || '';
        if (body.trim()) method = '文字层';
      }
      var getImage = pdf ? function(pixels) { return rasterPage(page, pixels); }
        : function(pixels) { return openImage(source, n, pixels); };
      var notice;
      if (!body.trim() || options.forceOCR) {
        try {
          var recognized = recognizedText(getImage(2400));
          if (recognized.trim()) {
            body = body.trim() && options.forceOCR ? body + '\n' + recognized : recognized;
            method = options.forceOCR && method === '文字层' ? '文字层和 OCR' : 'OCR';
          }
        } catch (error) {
          // A model can still inspect an explicitly requested visual preview.
          if (!options.includeImage) throw error;
          notice = String(error.message || error);
        }
      }
      if (n === options.offset && options.includeImage) result.imageDataUrl = jpegPreview(getImage);
      result.pages.push({number:n + 1, text:body, method:method, notice:notice});
    }
    return JSON.stringify(result);
  } catch (error) {
    return JSON.stringify({error:String(error.message || error)});
  }
}
