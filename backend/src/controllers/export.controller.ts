import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../security/jwt';
import { ExportService } from '../services/export.service';
import { EmailService } from '../services/email.service';
import { prisma } from '../database/prisma';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { isValidSignature } from '../security/signed-url';
import { T } from '../config/i18n';

export class ExportController {
  public static async createFullExport(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user) {
      res.status(401).json({ error: T('No autorizado', 'Não autorizado', 'Unauthorized') });
      return;
    }

    const { pin } = req.body;
    if (!pin || pin.length !== 4) {
      res.status(400).json({ error: T('Debes proporcionar tu PIN de 4 dígitos para cifrar la exportación', 'Você deve informar seu PIN de 4 dígitos para criptografar a exportação', 'You must provide your 4-digit PIN to encrypt the export') });
      return;
    }

    try {
      const result = await ExportService.generateFullDataExport(req.user.userId, pin);

      // Email the download link (best-effort)
      const u = await prisma.user.findUnique({
        where: { id: req.user.userId },
        select: { email: true, fullName: true, language: true },
      });
      let emailed = false;
      if (u?.email) {
        const r = await EmailService.sendVaultBackup(u.email, {
          fullName: u.fullName || '',
          downloadUrl: result.downloadUrl,
          expiresAt: new Date(result.expiresAt),
          lang: u.language,
        }).catch(() => ({ status: 'FAILED' as const }));
        emailed = r.status === 'SENT';
      }

      res.json({
        success: true,
        message: T('Archivo ZIP cifrado generado con éxito. Expira en 24 horas.', 'Arquivo ZIP criptografado gerado com sucesso. Expira em 24 horas.', 'Encrypted ZIP file generated successfully. It expires in 24 hours.'),
        downloadUrl: result.downloadUrl,
        expiresAt: result.expiresAt,
        filename: result.filename,
        emailed,
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message || T('Error generando exportación', 'Erro ao gerar a exportação', 'Error generating the export') });
    }
  }

  public static async downloadExportFile(req: Request, res: Response): Promise<void> {
    const { filename } = req.params;
    const sanitizedFilename = path.basename(filename);
    // Sin firma vigente no se entrega: este endpoint no validaba NADA, así que el
    // export completo (toda la bóveda del titular) se bajaba solo con el nombre.
    if (!isValidSignature(`exports/${sanitizedFilename}`, req.query.exp, req.query.sig)) {
      res.status(403).send(T('Enlace inválido o vencido. Generá la exportación de nuevo desde tu cuenta.', 'Link inválido ou expirado. Gere a exportação novamente pela sua conta.', 'Invalid or expired link. Generate the export again from your account.'));
      return;
    }
    const filePath = path.join(config.storage.uploadDir, 'exports', sanitizedFilename);

    if (!fs.existsSync(filePath)) {
      res.status(404).send(T('Enlace de descarga expirado o archivo no encontrado.', 'Link de download expirado ou arquivo não encontrado.', 'Download link expired or file not found.'));
      return;
    }

    res.download(filePath, sanitizedFilename);
  }
}
