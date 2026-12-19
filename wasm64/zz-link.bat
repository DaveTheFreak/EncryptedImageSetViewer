@echo off
REM Rebuild recipe for public/jxl64/jxl_enc64.js|.wasm (libjxl v0.11.1, memory64).
REM The toolchain is NOT shipped: install emsdk 7.0.5 + cmake + ninja + python
REM and a libjxl v0.11.1 memory64 build, then point the variables below at them.
REM The compiled output ships in public/jxl64/ — the app never needs this
REM folder at runtime.
set EMSDK=D:\TOOLS\zz-emsdk
set EMSDK_NODE=D:\TOOLS\zz-emsdk\node\24.19.0_64bit\bin\node.exe
set PATH=D:\TOOLS\zz-ninja;D:\TOOLS\zz-python;D:\TOOLS\zz-emsdk\upstream\emscripten;D:\TOOLS\zz-emsdk\node\24.19.0_64bit\bin;%PATH%
set JXL=D:\TOOLS\zz-libjxl
set SRC=%~dp0
D:\TOOLS\zz-emsdk\upstream\emscripten\em++.exe -O2 ^
  -sMEMORY64=1 -pthread -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=17179869184 ^
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=moduleFactory ^
  -sENVIRONMENT=web,worker -sFILESYSTEM=0 -sALLOW_TABLE_GROWTH=1 ^
  -sEXPORTED_FUNCTIONS=_jxl_encode64,_jxl_alloc,_jxl_out_size,_jxl_free_out,_jxl_last_err ^
  -sEXPORTED_RUNTIME_METHODS=HEAPU8 ^
  --post-js %SRC%post.js ^
  -I%JXL%\lib\include -I%JXL%\build-m64\lib\include ^
  %SRC%wrapper.cpp ^
  %JXL%\build-m64\lib\libjxl.a %JXL%\build-m64\lib\libjxl_threads.a %JXL%\build-m64\lib\libjxl_cms.a ^
  %JXL%\build-m64\third_party\highway\libhwy.a ^
  %JXL%\build-m64\third_party\brotli\libbrotlienc.a %JXL%\build-m64\third_party\brotli\libbrotlidec.a %JXL%\build-m64\third_party\brotli\libbrotlicommon.a ^
  %JXL%\build-m64\third_party\liblcms2.a ^
  -o %SRC%out\jxl_enc64.js
