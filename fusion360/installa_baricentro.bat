@echo off
setlocal EnableExtensions
rem Installa l'add-in Baricentro STEP per Fusion 360.
rem Va bene sia scaricato da solo (scarica i file dal sito) sia aperto dalla
rem cartella del progetto (copia la cartella BaricentroStep accanto).
set "SITE=https://simoita.github.io/genetic-diagram-effe/fusion360/BaricentroStep"
set "SRC=%~dp0BaricentroStep"
set "DST=%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns\BaricentroStep"

echo.
echo Installazione di Baricentro STEP per Fusion 360...
echo.

if not exist "%DST%" mkdir "%DST%"
if not exist "%DST%\palette" mkdir "%DST%\palette"
if not exist "%DST%\resources" mkdir "%DST%\resources"

if exist "%SRC%\BaricentroStep.manifest" goto copylocal
goto download

:copylocal
echo Copio i file dalla cartella locale...
xcopy "%SRC%\*" "%DST%\" /E /I /Y >nul
goto check

:download
echo Scarico i file dell'add-in da GitHub Pages...
curl.exe -L -f -s -o "%DST%\BaricentroStep.manifest" "%SITE%/BaricentroStep.manifest"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\BaricentroStep.py" "%SITE%/BaricentroStep.py"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\palette\index.html" "%SITE%/palette/index.html"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\resources\16x16.png" "%SITE%/resources/16x16.png"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\resources\16x16@2x.png" "%SITE%/resources/16x16@2x.png"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\resources\32x32.png" "%SITE%/resources/32x32.png"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\resources\32x32@2x.png" "%SITE%/resources/32x32@2x.png"
if errorlevel 1 goto downloaderror
curl.exe -L -f -s -o "%DST%\resources\64x64.png" "%SITE%/resources/64x64.png"
if errorlevel 1 goto downloaderror
goto check

:check
if not exist "%DST%\BaricentroStep.py" goto installerror
if not exist "%DST%\BaricentroStep.manifest" goto installerror
if not exist "%DST%\palette\index.html" goto installerror

echo.
echo Baricentro STEP installato in:
echo   %DST%
echo.
echo In Fusion 360: Strumenti ^> Add-in ^> Script e Add-in
echo scheda "Add-in", seleziona Baricentro STEP e premi Run.
echo Clicca "Baricentro STEP" e inserisci la password di Baricentro.
echo.
pause
exit /b 0

:downloaderror
echo.
echo ERRORE: non riesco a scaricare i file dell'add-in.
echo Controlla la connessione a Internet e riprova.
pause
exit /b 1

:installerror
echo.
echo ERRORE: installazione non riuscita.
pause
exit /b 1
