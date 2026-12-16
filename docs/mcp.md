# Servidor MCP Remoto — Task Manager PWA

El Cloudflare Worker expone un servidor **Model Context Protocol (MCP)** remoto mediante transporte **Streamable HTTP** en `/mcp` (`https://<tu-worker>/mcp`).

## Conectar ChatGPT por OAuth

1. Despliega el Worker y los recursos de la PWA juntos. El Worker crea la tabla `mcp_oauth` automáticamente en D1 y reutiliza la configuración de Google y cifrado de la aplicación.
2. En ChatGPT, introduce `https://<tu-worker>/mcp`, selecciona **OAuth** y el registro dinámico de cliente público con PKCE S256. El alcance es `mcp`.
3. Si aparece **Continuar**, abre Task Manager en el mismo navegador, inicia sesión con Google y vuelve a la pestaña de autorización.
4. Revisa los permisos antes de autorizar. La conexión permite leer, modificar y eliminar tareas en todos tus perfiles. Puedes revocarla en **Configuración → Acceso remoto (MCP) → ChatGPT (OAuth)**.

El descubrimiento usa `/.well-known/oauth-protected-resource/mcp` y `/.well-known/oauth-authorization-server`. El registro en `/register` admite una URL específica de ChatGPT por registro en `https://chatgpt.com/connector/oauth/<id>` (con sufijo opcional `/callback` o `/redirect`). El identificador de cliente incluye el hash de la URL exacta. También se mantienen las URL de retorno anteriores `https://chatgpt.com/connector_platform_oauth_redirect` y `https://platform.openai.com/apps-manage/oauth`. Cada conjunto de URL tiene un identificador de cliente público estable y no requiere secreto.

El código de `/authorize` caduca en cinco minutos y se canjea una vez en `/token`. El acceso dura una hora. Cada renovación reemplaza ambos tokens y abre un nuevo plazo de 30 días para renovar. `/revoke` invalida la conexión completa. La sesión de la PWA y la autorización de ChatGPT son independientes después del consentimiento.

## 1. Generar un token personal

1. Inicia sesión en Task Manager PWA.
2. Abre el menú de acciones → **Configuración** → **Acceso remoto (MCP)**.
3. Escribe un nombre para el token (por ejemplo, `Claude Desktop` o `Cursor`), elige si tiene acceso a todos los workspaces o solo a uno, y pulsa **Generar token**.
4. Copia el token generado (`tm_...`) o el snippet JSON de configuración. El token se guarda solo como hash SHA-256 en D1 y no vuelve a mostrarse; puedes revocarlo en cualquier momento desde el mismo panel.

## 2. Configurar tu cliente MCP

Ejemplo de configuración para clientes compatibles con MCP Streamable HTTP:

```json
{
  "mcpServers": {
    "taskmanager": {
      "url": "https://<tu-dominio>/mcp",
      "headers": {
        "Authorization": "Bearer tm_<tu-token>"
      }
    }
  }
}
```

## 3. Herramientas disponibles

| Herramienta | Descripción |
|---|---|
| `list_profiles` | Lista los workspaces accesibles y sus estados (incluyendo estados personalizados y terminales). |
| `list_tasks` | Lista y filtra tareas por estado, prioridad, categoría, texto, rango de fechas y completadas. |
| `get_task` | Obtiene el detalle completo de una tarea por `taskId` o `ticketNumber`. |
| `create_task` | Crea una nueva tarea (título, estado, prioridad, categoría, ticket, fechas, notas, subtareas, dependencias). |
| `update_task` | Actualiza parcialmente cualquier campo de una tarea existente sin perder el resto. |
| `move_task_status` | Mueve una tarea entre estados (por clave o etiqueta), actualiza `completedAt` y añade entrada opcional a `statusLog`. |
| `close_task` | Cierra una tarea moviéndola al estado terminal del workspace, fija `completedAt` y opcionalmente completa subtareas. |
| `manage_subtasks` | Añade, marca, desmarca, alterna, elimina o reemplaza subtareas de una tarea. |
| `delete_task` | Elimina permanentemente una tarea. |

## 4. Seguridad

- Autenticación mediante `Authorization: Bearer` con un token personal u OAuth.
- Los tokens se almacenan hasheados con SHA-256 en las tablas `mcp_tokens` y `mcp_oauth` de D1.
- Todos los campos sensibles de las tareas siguen cifrándose con AES-256-GCM mediante `DATA_ENCRYPTION_KEY`, igual que en la PWA.
- Aislamiento estricto por usuario (`user_id`) y soporte opcional de restricción por workspace (`profile_id`).
