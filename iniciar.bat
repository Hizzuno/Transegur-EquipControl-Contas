@echo off
title EquipControl - Gestao de Contas

cd /d "%~dp0"

echo ====================================
echo INICIANDO EQUIPCONTROL - GESTAO DE CONTAS
echo ====================================

if not exist node_modules (
  echo.
  echo Primeira execucao: instalando dependencias...
  call npm install
)

npm start

pause
