terraform {
  required_version = ">= 1.6.0"

  required_providers {
    render = {
      source  = "render-oss/render"
      version = "1.9.1"
    }
    neon = {
      source  = "neondatabase/neon"
      version = "0.19.0-beta.5"
    }
    vercel = {
      source  = "vercel/vercel"
      version = "~> 2.0"
    }
  }
}
