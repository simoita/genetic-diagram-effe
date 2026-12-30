@echo off
setlocal EnableExtensions
rem Installa Cascade Bridge per Fusion 360.
rem Se la cartella CascadeBridge e' accanto a questo file la copia,
rem altrimenti scarica i file dal sito dell'app.
set "SITE=https://simoita.github.io/genetic-diagram-effe/fusion360"
set "SOURCE_URL=%SITE%/CascadeBridge"
set "SRC=%~dp0CascadeBridge"
set "DST=%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns\CascadeBridge"

echo.
echo Installazione di Cascade Bridge per Fusion 360...
echo.

if not exist "%DST%\palette" mkdir "%DST%\palette"

if exist "%SRC%\CascadeBridge.manifest" goto copylocal
goto download

:copylocal
echo Copio i file dalla cartella locale...
xcopy "%SRC%\*" "%DST%\" /E /I /Y >nul
goto check

:download
echo Scarico i file dal sito %SITE% ...
curl.exe -L -f -s -o "%DST%\CascadeBridge.manifest" "%SOURCE_URL%/CascadeBridge.manifest"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\CascadeBridge.py" "%SOURCE_URL%/CascadeBridge.py"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\palette\index.html" "%SOURCE_URL%/palette/index.html"
if errorlevel 1 goto downloaderror
goto check

:downloaderror
echo.
echo ERRORE: non riesco a scaricare i file dal sito.
echo Controlla la connessione a Internet oppure scarica CascadeBridge.zip.
pause
exit /b 1

:check
if not exist "%DST%\CascadeBridge.py" goto installerror
if not exist "%DST%\CascadeBridge.manifest" goto installerror
if not exist "%DST%\palette\index.html" goto installerror

echo.
echo Cascade Bridge installato in:
echo   %DST%
echo.
echo In Fusion 360: Strumenti ^> Add-in ^> Script e Add-in
echo scheda "Add-in", seleziona Cascade Bridge e premi Run.
echo La palette si collega da sola al diagramma: non serve nessun file JSON.
echo.
pause
exit /b 0

:installerror
echo.
echo ERRORE: installazione non riuscita.
pause
exit /b 1
