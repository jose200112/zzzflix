# ---------------------------------------------------------------
# Página de administración: Amazon Cognito + autorizador JWT + Lambda propia.
#
# Inicio de sesión con MFA, rutas GET /admin/* que listan pendientes, reportes,
# estado y cupo, y POST /admin/moderate para actuar: aprobar, rechazar, borrar,
# descartar reportes, banear y cerrar o abrir los comentarios.
#
# Cadena de seguridad: Cognito (contraseña + MFA) -> API Gateway valida el JWT
# -> la Lambda comprueba otra vez que el correo es el del administrador. Su rol
# de IAM solo toca la tabla (y nunca los contadores): ni Bedrock ni SSM.
# ---------------------------------------------------------------

locals {
  # Solo hay un administrador: la misma dirección que recibe las alertas
  admin_email = var.alert_email

  admin_callback_urls = [
    "https://${local.fqdn}/admin/callback",
    "http://localhost:5173/admin/callback",
  ]
  admin_logout_urls = [
    "https://${local.fqdn}/admin",
    "http://localhost:5173/admin",
  ]
}

# --- Cognito ------------------------------------------------------

resource "aws_cognito_user_pool" "admin" {
  name = "${var.project_name}-admin"

  # Solo el administrador (creado aquí abajo): nadie puede registrarse
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  # MFA siempre, con app de autenticación (TOTP). Sin SMS: no cuesta ni se
  # puede interceptar por SIM swapping.
  mfa_configuration = "ON"
  software_token_mfa_configuration {
    enabled = true
  }

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  password_policy {
    minimum_length                   = 14
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = true
    temporary_password_validity_days = 3
  }

  # Sin "olvidé mi contraseña" autoservicio: solo la restablece el administrador
  # de la cuenta de AWS (yo)
  account_recovery_setting {
    recovery_mechanism {
      name     = "admin_only"
      priority = 1
    }
  }

  # Evita borrarlo por accidente: para destruirlo hay que ponerlo en INACTIVE
  deletion_protection = "ACTIVE"
}

# Dominio del inicio de sesión alojado por Cognito:
# https://<prefijo>.auth.<region>.amazoncognito.com
# El prefijo debe ser único en la región; se añade un trozo de hash de la cuenta.
resource "aws_cognito_user_pool_domain" "admin" {
  domain       = "${var.project_name}-admin-${substr(sha256(data.aws_caller_identity.comments.account_id), 0, 8)}"
  user_pool_id = aws_cognito_user_pool.admin.id
}

# Cliente de la web (SPA): flujo de código con PKCE y sin secreto, porque un
# secreto dentro de una web pública no sería secreto.
resource "aws_cognito_user_pool_client" "admin" {
  name         = "${var.project_name}-admin-web"
  user_pool_id = aws_cognito_user_pool.admin.id

  generate_secret = false

  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = local.admin_callback_urls
  logout_urls                          = local.admin_logout_urls

  explicit_auth_flows = ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true

  # Sesiones cortas
  id_token_validity      = 60
  access_token_validity  = 60
  refresh_token_validity = 1
  token_validity_units {
    id_token      = "minutes"
    access_token  = "minutes"
    refresh_token = "days"
  }
}

# El único usuario. Cognito le envía por correo una contraseña temporal (no
# pasa por Terraform ni por su estado) y en el primer acceso pide cambiarla y
# configurar la app de MFA.
resource "aws_cognito_user" "admin" {
  user_pool_id = aws_cognito_user_pool.admin.id
  username     = local.admin_email

  attributes = {
    email          = local.admin_email
    email_verified = "true"
  }

  desired_delivery_mediums = ["EMAIL"]
}

# --- Lambda -------------------------------------------------------

data "archive_file" "admin" {
  type        = "zip"
  output_path = "${path.module}/build/admin.zip"

  source {
    content  = file("${path.module}/lambda/admin/index.mjs")
    filename = "admin/index.mjs"
  }

  source {
    content  = file("${path.module}/lambda/shared/common.mjs")
    filename = "shared/common.mjs"
  }
}

resource "aws_iam_role" "admin" {
  name               = "${var.project_name}-admin-lambda"
  assume_role_policy = data.aws_iam_policy_document.comments_assume.json
}

resource "aws_iam_role_policy_attachment" "admin_logs" {
  role       = aws_iam_role.admin.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# Permisos sobre la tabla. Scan hace falta para listar los pendientes (no hay
# índice por estado); la tabla es pequeña. Las transacciones no tienen permiso
# propio: se autorizan con los de cada operación (PutItem, UpdateItem, DeleteItem).
data "aws_iam_policy_document" "admin_db" {
  statement {
    sid       = "ReadTable"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan"]
    resources = [aws_dynamodb_table.comments.arn]
  }

  statement {
    sid       = "WriteModeration"
    actions   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.comments.arn]
  }

  # Un Deny gana a cualquier Allow: ni un fallo en la Lambda de admin puede
  # tocar los contadores de topes diarios (#limits).
  statement {
    sid       = "NeverTouchDailyCaps"
    effect    = "Deny"
    actions   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.comments.arn]

    condition {
      test     = "ForAnyValue:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["#limits"]
    }
  }
}

resource "aws_iam_role_policy" "admin_db" {
  name   = "dynamodb"
  role   = aws_iam_role.admin.id
  policy = data.aws_iam_policy_document.admin_db.json
}

resource "aws_cloudwatch_log_group" "admin" {
  name              = "/aws/lambda/${var.project_name}-admin"
  retention_in_days = 14
}

resource "aws_lambda_function" "admin" {
  function_name = "${var.project_name}-admin"
  role          = aws_iam_role.admin.arn
  runtime       = "nodejs24.x"
  handler       = "admin/index.handler"
  timeout       = 10
  memory_size   = 128

  filename         = data.archive_file.admin.output_path
  source_code_hash = data.archive_file.admin.output_base64sha256

  environment {
    variables = {
      TABLE_NAME       = aws_dynamodb_table.comments.name
      ADMIN_EMAIL      = local.admin_email
      COMMENTS_ENABLED = tostring(var.comments_enabled)
      DAILY_CAP        = tostring(var.daily_comment_cap)
      GUARDRAIL_CAP    = tostring(var.guardrail_daily_cap)
      REPORT_DAILY_CAP = tostring(var.daily_report_cap)
    }
  }

  depends_on = [aws_cloudwatch_log_group.admin]
}

# --- API Gateway: misma API, rutas protegidas con el JWT de Cognito --

resource "aws_apigatewayv2_authorizer" "admin" {
  api_id           = aws_apigatewayv2_api.comments.id
  name             = "cognito-admin"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    audience = [aws_cognito_user_pool_client.admin.id]
    issuer   = "https://${aws_cognito_user_pool.admin.endpoint}"
  }
}

resource "aws_apigatewayv2_integration" "admin" {
  api_id                 = aws_apigatewayv2_api.comments.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.admin.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "admin" {
  for_each = toset([
    "GET /admin/pending",
    "GET /admin/reports",
    "GET /admin/status",
    "GET /admin/usage",
    "POST /admin/moderate",
  ])

  api_id             = aws_apigatewayv2_api.comments.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.admin.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.admin.id
}

# Solo las rutas /admin/* de la API pueden invocar esta Lambda
resource "aws_lambda_permission" "admin_apigw" {
  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.admin.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.comments.execution_arn}/*/*/admin/*"
}

# La Lambda de administración falla
resource "aws_cloudwatch_metric_alarm" "admin_errors" {
  alarm_name          = "${var.project_name}-admin-errors"
  alarm_description   = "La Lambda de administracion esta devolviendo errores"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.admin.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# --- Salidas (no son secretas: la web las necesita para iniciar sesión) --

# Dirección del login alojado de Cognito: la usan la salida y la variable de GitHub
locals {
  admin_login_domain = "https://${aws_cognito_user_pool_domain.admin.domain}.auth.${data.aws_region.comments.region}.amazoncognito.com"
}

output "admin_login_domain" {
  value = local.admin_login_domain
}

output "admin_client_id" {
  value = aws_cognito_user_pool_client.admin.id
}
