# Proceso de release

Este proyecto publica en dos sitios: **GitHub Releases** (automático) y **npm**
(`@sora/baileys`, opcional según el secret `NPM_TOKEN`).

## Publicar una versión

1. **Sube la versión** en `package.json` (semver: patch/minor/major).
2. **Mueve el CHANGELOG**: renombra `## [Unreleased]` a `## [x.y.z] - AAAA-MM-DD`
   y añade al final el enlace de comparación de la versión anterior.
3. **Commit** de la preparación:
   ```bash
   git add package.json CHANGELOG.md
   git commit -m "chore: v0.x.y"
   ```
4. **Tag anotado** y push (commits + tag):
   ```bash
   git tag -a v0.x.y -m "v0.x.y"
   git push origin main --follow-tags
   ```
5. El workflow **`.github/workflows/release.yml`** se dispara con el tag `v*`:
   - instala, **build** y **test** (si algo falla, no hay release);
   - crea el **GitHub Release** con `gh release create --generate-notes`;
   - si existe el secret **`NPM_TOKEN`**, ejecuta `npm publish --access public`.

## Configurar npm (opcional)

Para que el workflow publique en npm:

1. Crea un *automation token* en npm con permiso de lectura/escritura del paquete.
2. En GitHub: **Settings → Secrets and variables → Actions → New repository secret**,
   nombre `NPM_TOKEN`, valor el token.
3. El paquete es *scoped* (`@sora/baileys`), por eso el workflow usa `--access public`.

Sin `NPM_TOKEN`, el step de npm se salta y solo se crea el release de GitHub.

## Releases históricas

`v0.2.0` y `v0.3.0` se crearon **manualmente** con `gh release create` porque sus
commits son anteriores a la existencia del workflow de release. Las versiones
futuras se crean solas al empujar el tag.

## Comprobar antes de publicar

```bash
npm run typecheck   # tsc sin errores
npm test            # build + suite de tests
npm pack --dry-run  # vista previa de lo que se publicaría
```